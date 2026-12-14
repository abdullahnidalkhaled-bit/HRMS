import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { todayYmd } from '@/utils/dates'
import { createFakeApi, fail, makeNode, makeSession, makeUser, pageOf, reply } from '../fakeApi'
import { operationalCalls, renderApp } from '../render'
import { stubShell } from '../stubs'

const EMPLOYEE = { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }
const MANAGER = { role: 'MANAGER', orgUnitId: 'unit-sales' }
const ADMIN = { role: 'ADMIN', orgUnitId: null }
const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null }

const today = () => `${todayYmd()}T00:00:00.000Z`
const iso = (daysAgo, time) => {
  const day = new Date(`${todayYmd()}T00:00:00.000Z`)
  day.setUTCDate(day.getUTCDate() - daysAgo)
  return `${day.toISOString().slice(0, 10)}T${time}.000Z`
}

/** A member's attendance backend with a tiny state machine: check-in opens a session, check-out closes it. */
function memberApi(initial = []) {
  const api = stubShell(createFakeApi())
  const sessions = [...initial]
  api.get('/attendance/me', ({ query }) => pageOf(sessions.slice(0, Number(query.limit ?? 20))))
  api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
  api.get('/org-units/:id', ({ params }) => ({ id: params.id, name: 'Sales', parentId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', parent: null, _count: { children: 0, users: 3 } }))
  api.post('/attendance/check-in', () => {
    const session = makeSession({ id: `s${sessions.length + 1}`, userId: 'user-me', workDate: today(), checkInAt: new Date().toISOString(), checkOutAt: null, orgUnitId: 'unit-sales' })
    sessions.unshift(session)
    return reply(201, session)
  })
  api.post('/attendance/check-out', () => {
    sessions[0] = { ...sessions[0], checkOutAt: new Date().toISOString() }
    return sessions[0]
  })
  return { api, sessions }
}

describe('who is offered check-in and check-out', () => {
  test.each([['EMPLOYEE', EMPLOYEE], ['MANAGER', MANAGER]])('a %s checks in, and the card then offers check-out', async (_role, session) => {
    const { api } = memberApi()
    renderApp({ route: '/', session, api })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: /^check in$/i }))
    await waitFor(() => expect(api.callsTo('POST', '/attendance/check-in')).toHaveLength(1))
    expect(await screen.findByRole('button', { name: /^check out$/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^check in$/i })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^check out$/i }))
    await waitFor(() => expect(api.callsTo('POST', '/attendance/check-out')).toHaveLength(1))
  })

  test.each([['ADMIN', ADMIN], ['SUPER_ADMIN', SUPER]])('a %s sees no check-in or check-out control anywhere, and the page never asks for "my" attendance', async (_role, session) => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/', session, api })
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/users').length).toBeGreaterThan(0)) // the dashboard is loaded
    expect(screen.queryByRole('button', { name: /check in|check out/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/my attendance status|are you checked in/i)).not.toBeInTheDocument()
    expect(api.callsTo('GET', '/attendance/me')).toHaveLength(0)
    expect(api.callsTo('POST', '/attendance/check-in')).toHaveLength(0)
  })

  test('a double click on Check in sends ONE request', async () => {
    const { api } = memberApi()
    let release
    api.post('/attendance/check-in', () => new Promise((resolve) => (release = () => resolve(reply(201, makeSession({ checkOutAt: null, workDate: today() }))))))
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: /^check in$/i })
    await user.dblClick(button)
    await waitFor(() => expect(api.callsTo('POST', '/attendance/check-in').length).toBeGreaterThan(0))
    expect(api.callsTo('POST', '/attendance/check-in')).toHaveLength(1)
    release()
  })

  test('a forgotten session closed by the system at check-out is reported as such, not as an ordinary check-out', async () => {
    const open = makeSession({ id: 's-old', checkInAt: iso(2, '08:00:00'), workDate: iso(2, '00:00:00'), checkOutAt: null })
    const { api } = memberApi([open])
    api.post('/attendance/check-out', () => makeSession({ ...open, checkOutAt: iso(2, '16:00:00'), autoClosed: true }))
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^check out$/i }))
    expect(await screen.findByText(/the system closed it automatically/i)).toBeInTheDocument()
  })
})

describe('one session per work date', () => {
  test('once today\'s session is closed the card says it is recorded and does NOT offer a second check-in', async () => {
    const closed = makeSession({ workDate: today(), checkInAt: `${todayYmd()}T05:00:00.000Z`, checkOutAt: `${todayYmd()}T06:00:00.000Z` })
    const { api } = memberApi([closed])
    renderApp({ route: '/', session: EMPLOYEE, api })
    expect(await screen.findByText(/today's attendance is recorded/i)).toBeInTheDocument()
    expect(screen.getByText(/one session is recorded per day/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^check in$/i })).not.toBeInTheDocument()
  })

  test('a session closed on an EARLIER day does not block today: Check in is offered', async () => {
    const yesterday = makeSession({ workDate: iso(1, '00:00:00'), checkInAt: iso(1, '08:00:00'), checkOutAt: iso(1, '16:00:00') })
    const { api } = memberApi([yesterday])
    renderApp({ route: '/', session: EMPLOYEE, api })
    expect(await screen.findByRole('button', { name: /^check in$/i })).toBeInTheDocument()
  })

  test('if the hint is wrong, the backend\'s ALREADY_RECORDED_FOR_DATE is explained and the card reloads', async () => {
    const yesterday = makeSession({ workDate: iso(1, '00:00:00'), checkInAt: iso(1, '08:00:00'), checkOutAt: iso(1, '16:00:00') })
    const { api } = memberApi([yesterday])
    api.post('/attendance/check-in', () => fail(409, 'ALREADY_RECORDED_FOR_DATE', 'You already have an attendance session for this work date', { workDate: todayYmd() }))
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^check in$/i }))
    expect(await screen.findByText(/only one session is recorded per day/i)).toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/attendance/me').length).toBeGreaterThan(1)) // reloaded after the failure
  })

  test('ALREADY_CHECKED_IN is explained too', async () => {
    const { api } = memberApi()
    api.post('/attendance/check-in', () => fail(409, 'ALREADY_CHECKED_IN', 'You are already checked in', { checkInAt: new Date().toISOString() }))
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^check in$/i }))
    expect(await screen.findByText(/already checked in/i)).toBeInTheDocument()
  })

  test.each([
    ['Your unit is not active: attendance cannot be recorded', /unit is not active/i],
    ['Your organization is not active: attendance cannot be recorded', /organization is not active/i],
    ['You do not belong to a unit: there is nowhere to record your attendance', /do not belong to a unit/i],
  ])('a 403 for "%s" says which rule applied', async (message, expected) => {
    const { api } = memberApi()
    api.post('/attendance/check-in', () => fail(403, 'FORBIDDEN', message))
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^check in$/i }))
    expect(await screen.findByText(expected)).toBeInTheDocument()
  })
})

describe('the attendance history', () => {
  const mine = [
    makeSession({ id: 's-snapshot', workDate: '2026-12-09T00:00:00.000Z', checkInAt: '2026-12-09T08:00:00.000Z', checkOutAt: '2026-12-09T16:00:00.000Z', orgUnitId: 'unit-sales' }),
    makeSession({ id: 's-history', workDate: '2026-12-08T00:00:00.000Z', checkInAt: '2026-12-08T08:00:00.000Z', checkOutAt: '2026-12-08T16:00:00.000Z', orgUnitId: null }),
    makeSession({ id: 's-gone', workDate: '2026-12-07T00:00:00.000Z', checkInAt: '2026-12-07T08:00:00.000Z', checkOutAt: '2026-12-07T16:00:00.000Z', orgUnitId: 'unit-deactivated' }),
  ]

  test('each session shows the unit it was RECORDED in; a session without one says "Not recorded", it never borrows the employee\'s current unit', async () => {
    const { api } = memberApi(mine) // the employee is in "Sales" NOW
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    const snapshotRow = (await screen.findAllByText('Dec 9, 2026', { exact: false }))[0].closest('tr')
    expect(within(snapshotRow).getByText('Sales')).toBeInTheDocument()

    const historyRow = (await screen.findAllByText('Dec 8, 2026', { exact: false }))[0].closest('tr')
    expect(within(historyRow).getByText('Not recorded')).toBeInTheDocument()
    expect(within(historyRow).queryByText('Sales')).not.toBeInTheDocument() // the current unit must not appear in its place

    const goneRow = (await screen.findAllByText('Dec 7, 2026', { exact: false }))[0].closest('tr')
    expect(within(goneRow).getByText(/inactive or unavailable unit/i)).toBeInTheDocument()
  })

  test('the work date is the stored calendar day and the times are in the session\'s own zone (22:30 UTC is 01:30 the next morning in Riyadh, on the SAME work date)', async () => {
    const riyadh = makeSession({ id: 's-riyadh', workDate: '2026-12-10T00:00:00.000Z', checkInAt: '2026-12-09T22:30:00.000Z', checkOutAt: '2026-12-10T05:30:00.000Z', timeZoneSnapshot: 'Asia/Riyadh', orgUnitId: 'unit-sales' })
    const { api } = memberApi([riyadh])
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    const row = (await screen.findAllByText('Dec 10, 2026', { exact: false }))[0].closest('tr')
    expect(within(row).getByText('01:30 AM')).toBeInTheDocument() // check-in in Riyadh
    expect(within(row).getByText('08:30 AM')).toBeInTheDocument() // check-out in Riyadh
    expect(within(row).getByText('Asia/Riyadh')).toBeInTheDocument() // and it says which zone
  })

  test('an automatically closed session is marked distinctly, and a corrected one says when it was corrected', async () => {
    const sessions = [
      makeSession({ id: 's-auto', workDate: '2026-12-09T00:00:00.000Z', autoClosed: true, orgUnitId: 'unit-sales' }),
      makeSession({ id: 's-fixed', workDate: '2026-12-08T00:00:00.000Z', correctedAt: '2026-12-09T11:05:00.000Z', orgUnitId: 'unit-sales' }),
      makeSession({ id: 's-open', workDate: '2026-12-07T00:00:00.000Z', checkOutAt: null, orgUnitId: 'unit-sales' }),
    ]
    const { api } = memberApi(sessions)
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    const auto = (await screen.findAllByText('Dec 9, 2026', { exact: false }))[0].closest('tr')
    expect(within(auto).getByText('Closed automatically')).toBeInTheDocument()
    const fixed = (await screen.findAllByText('Dec 8, 2026', { exact: false }))[0].closest('tr')
    expect(within(fixed).getByText('Corrected')).toHaveAttribute('title', expect.stringMatching(/corrected by an administrator at .*11:05/i))
    const open = (await screen.findAllByText('Dec 7, 2026', { exact: false }))[0].closest('tr')
    expect(within(open).getByText('In progress')).toBeInTheDocument()
  })

  test('there is no way to correct a session from the member\'s own history', async () => {
    const { api } = memberApi(mine)
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    await screen.findAllByText('Dec 9, 2026', { exact: false })
    expect(screen.queryByRole('button', { name: /correct/i })).not.toBeInTheDocument()
  })

  test('an empty history is an honest empty state', async () => {
    const { api } = memberApi([])
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    expect(await screen.findByText(/no sessions|no attendance/i)).toBeInTheDocument()
  })

  test('a failed history load is an error state with a retry, not a blank table', async () => {
    const { api } = memberApi([])
    api.get('/attendance/me', () => fail(500, 'INTERNAL_ERROR', 'Something went wrong'))
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    expect((await screen.findAllByRole('button', { name: /try again/i })).length).toBeGreaterThan(0)
  })
})

describe('the team attendance', () => {
  const rowOf = (id, name, { current = 'unit-sales', recorded = 'unit-ops', ...extra } = {}) => ({
    ...makeSession({ id, userId: `u-${id}`, orgUnitId: recorded, workDate: today(), checkInAt: `${todayYmd()}T08:00:00.000Z`, checkOutAt: `${todayYmd()}T16:00:00.000Z`, ...extra }),
    user: { id: `u-${id}`, name, orgUnitId: current },
  })

  function teamApi(rows) {
    const api = stubShell(createFakeApi())
    api.get('/attendance', () => pageOf(rows))
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales'), makeNode('unit-ops', 'Operations')])
    return api
  }

  test('a row shows the unit the session was recorded in, not the employee\'s CURRENT unit (which the API also sends)', async () => {
    const api = teamApi([rowOf('r1', 'Eve Employee', { current: 'unit-sales', recorded: 'unit-ops' }), rowOf('r2', 'Old Record', { current: 'unit-sales', recorded: null })])
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const eve = (await screen.findAllByText('Eve Employee'))[0].closest('tr')
    expect(within(eve).getByText('Operations')).toBeInTheDocument()
    expect(within(eve).queryByText('Sales')).not.toBeInTheDocument()
    const old = screen.getAllByText('Old Record')[0].closest('tr')
    expect(within(old).getByText('Not recorded')).toBeInTheDocument()
    expect(within(old).queryByText('Sales')).not.toBeInTheDocument()
  })

  test('a MANAGER sees what the backend sends them, with the note that explains their scope, and cannot correct anything', async () => {
    const api = teamApi([rowOf('r1', 'Eve Employee')])
    renderApp({ route: '/attendance/team', session: MANAGER, api })
    expect((await screen.findAllByText('Eve Employee')).length).toBeGreaterThan(0)
    expect(screen.getByText(/sessions recorded in your current unit tree/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /correct/i })).not.toBeInTheDocument()
  })

  test('the UI adds nothing to what the backend answered: sessions the backend did not return are not shown, whatever the employee\'s current unit', async () => {
    const api = teamApi([rowOf('r1', 'Visible Vera')]) // the backend hid "Hidden Hank": his session has no recorded unit
    renderApp({ route: '/attendance/team', session: MANAGER, api })
    expect((await screen.findAllByText('Visible Vera')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Hidden Hank')).not.toBeInTheDocument()
  })

  test('an ADMIN never names an Organization: the team request carries no organizationId', async () => {
    const api = teamApi([rowOf('r1', 'Eve Employee')])
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    await screen.findAllByText('Eve Employee')
    expect(api.callsTo('GET', '/attendance').length).toBeGreaterThan(0)
    expect(api.callsTo('GET', '/attendance').every((c) => !('organizationId' in c.query))).toBe(true)
  })

  test.each(['/attendance/team', '/attendance'])('the platform identity has no attendance: %s is denied (even through the address bar) and no operational request is made', async (route) => {
    const api = teamApi([rowOf('r1', 'Eve Employee')])
    renderApp({ route, session: SUPER, api })
    expect((await screen.findAllByText(/access denied/i)).length).toBeGreaterThan(0)
    expect(screen.queryByText('Eve Employee')).not.toBeInTheDocument()
    expect(operationalCalls(api)).toEqual([])
  })

  test('a 403 on the team list is an access-denied state and the rows loaded before it are gone', async () => {
    let denied = false
    const api = teamApi([])
    api.get('/attendance', () => (denied ? fail(403, 'FORBIDDEN', 'You are not allowed to do this') : pageOf([rowOf('r1', 'Eve Employee')])))
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    expect((await screen.findAllByText('Eve Employee')).length).toBeGreaterThan(0)
    denied = true
    // changing the date range asks the backend again - and now it refuses
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: iso(3, '00:00:00').slice(0, 10) } })
    expect((await screen.findAllByText(/access denied/i)).length).toBeGreaterThan(0)
    expect(screen.queryAllByText('Eve Employee')).toHaveLength(0)
  })
})

describe('correcting a check-out', () => {
  const target = {
    ...makeSession({ id: 'fix-1', userId: 'u-1', workDate: '2026-12-09T00:00:00.000Z', checkInAt: '2026-12-09T08:00:00.000Z', checkOutAt: '2026-12-09T09:00:00.000Z', orgUnitId: 'unit-sales', timeZoneSnapshot: 'Asia/Riyadh' }),
    user: { id: 'u-1', name: 'Eve Employee', orgUnitId: 'unit-sales' },
  }

  function correctionApi() {
    const api = stubShell(createFakeApi())
    api.get('/attendance', () => pageOf([target]))
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
    return api
  }
  const openDialog = async (user) => {
    await user.click((await screen.findAllByRole('button', { name: /correct check-out/i }))[0])
    return screen.findByRole('dialog')
  }
  const setTime = (dialog, value) => fireEvent.change(within(dialog).getByLabelText(/new check-out time/i), { target: { value } })

  test('an ADMIN can correct: the time is read in the SESSION\'s zone and sent as an instant with a reason', async () => {
    const api = correctionApi()
    api.patch('/attendance/:id', ({ params, body }) => makeSession({ id: params.id, checkOutAt: body.checkOutAt, correctedAt: new Date().toISOString() }))
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const user = userEvent.setup()
    const dialog = await openDialog(user)
    expect(within(dialog).getByText(/\(Asia\/Riyadh\)/)).toBeInTheDocument()

    setTime(dialog, '2026-12-09T17:30') // 17:30 in Riyadh = 14:30 UTC
    await user.type(within(dialog).getByLabelText(/reason/i), 'Forgot to check out, confirmed by the lead')
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))

    await waitFor(() => expect(api.callsTo('PATCH', '/attendance/fix-1')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/attendance/fix-1')[0].body).toEqual({ checkOutAt: '2026-12-09T14:30:00.000Z', reason: 'Forgot to check out, confirmed by the lead' })
    expect(await screen.findByText(/check-out was corrected|correction saved|corrected/i)).toBeInTheDocument()
  })

  test('a reason is required: too short, nothing is sent', async () => {
    const api = correctionApi()
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const user = userEvent.setup()
    const dialog = await openDialog(user)
    setTime(dialog, '2026-12-09T17:30')
    await user.type(within(dialog).getByLabelText(/reason/i), 'no')
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))
    expect(await within(dialog).findByText(/at least 3/i)).toBeInTheDocument()
    expect(api.callsTo('PATCH', '/attendance/fix-1')).toHaveLength(0)
  })

  test('a check-out before the check-in, or in the future, is stopped before any request', async () => {
    const api = correctionApi()
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const user = userEvent.setup()
    const dialog = await openDialog(user)
    await user.type(within(dialog).getByLabelText(/reason/i), 'A good reason')

    setTime(dialog, '2026-12-09T10:00') // 07:00 UTC, before the 08:00 UTC check-in
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))
    expect(await within(dialog).findByText(/before the check-in|earlier than the check-in/i)).toBeInTheDocument()

    setTime(dialog, '2999-01-01T10:00')
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))
    expect(await within(dialog).findByText(/future/i)).toBeInTheDocument()
    expect(api.callsTo('PATCH', '/attendance/fix-1')).toHaveLength(0)
  })

  test.each([
    [fail(400, 'INVALID_ATTENDANCE_INTERVAL', 'overlap', { nextCheckInAt: '2026-12-09T20:00:00.000Z' }), /next session|overlap/i],
    [fail(400, 'VALIDATION_ERROR', 'Nothing to update'), /already the check-out time/i],
  ])('the backend\'s refusal is put on the time field (%#)', async (refusal, expected) => {
    const api = correctionApi()
    api.patch('/attendance/:id', () => refusal)
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const user = userEvent.setup()
    const dialog = await openDialog(user)
    setTime(dialog, '2026-12-09T17:30')
    await user.type(within(dialog).getByLabelText(/reason/i), 'A good reason')
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))
    expect(await within(dialog).findByText(expected)).toBeInTheDocument()
    expect(within(dialog).getByLabelText(/reason/i)).toHaveValue('A good reason') // recoverable: what was typed stays
  })

  test('a 409 (changed by someone else) and a 404 (no longer yours) are explained, and the list is reloaded', async () => {
    const api = correctionApi()
    api.patch('/attendance/:id', () => fail(409, 'CONFLICT', 'The attendance record was changed by someone else'))
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const user = userEvent.setup()
    const dialog = await openDialog(user)
    setTime(dialog, '2026-12-09T17:30')
    await user.type(within(dialog).getByLabelText(/reason/i), 'A good reason')
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))
    expect(await within(dialog).findByText(/changed by someone else|reload/i)).toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/attendance').length).toBeGreaterThan(2)) // refreshed

    api.patch('/attendance/:id', () => fail(404, 'NOT_FOUND', 'Attendance record not found'))
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))
    expect(await within(dialog).findByText(/not found/i)).toBeInTheDocument()
  })

  test('an open session can be closed through the same dialog', async () => {
    const open = { ...target, id: 'open-1', checkOutAt: null }
    const api = correctionApi()
    api.get('/attendance', () => pageOf([open]))
    api.patch('/attendance/:id', ({ params, body }) => makeSession({ id: params.id, checkOutAt: body.checkOutAt }))
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const user = userEvent.setup()
    const dialog = await openDialog(user)
    expect(within(dialog).getByText('In progress')).toBeInTheDocument()
    setTime(dialog, '2026-12-09T17:00')
    await user.type(within(dialog).getByLabelText(/reason/i), 'Employee left at five')
    await user.click(within(dialog).getByRole('button', { name: /save correction/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/attendance/open-1')).toHaveLength(1))
  })

  test('a double click on Save sends ONE request', async () => {
    const api = correctionApi()
    let release
    api.patch('/attendance/:id', ({ params, body }) => new Promise((resolve) => (release = () => resolve(makeSession({ id: params.id, checkOutAt: body.checkOutAt })))))
    renderApp({ route: '/attendance/team', session: ADMIN, api })
    const user = userEvent.setup()
    const dialog = await openDialog(user)
    setTime(dialog, '2026-12-09T17:30')
    await user.type(within(dialog).getByLabelText(/reason/i), 'A good reason')
    await user.dblClick(within(dialog).getByRole('button', { name: /save correction/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/attendance/fix-1').length).toBeGreaterThan(0))
    expect(api.callsTo('PATCH', '/attendance/fix-1')).toHaveLength(1)
    release()
  })

  test('on a user\'s page the correction is offered to administrators only', async () => {
    for (const [session, offered] of [[ADMIN, true], [MANAGER, false]]) {
      const api = correctionApi()
      api.get('/users/:id', () => makeUser({ id: 'u-1', name: 'Eve Employee', role: 'EMPLOYEE', orgUnitId: 'unit-sales' }))
      api.get('/users/:id/transfers', () => pageOf([]))
      const view = renderApp({ route: '/users/u-1', session, api })
      await screen.findByRole('heading', { level: 1, name: 'Eve Employee' })
      await screen.findAllByText('Dec 9, 2026', { exact: false })
      expect(screen.queryAllByRole('button', { name: /correct check-out/i }).length > 0).toBe(offered)
      view.unmount()
    }
  })
})

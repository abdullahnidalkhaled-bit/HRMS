import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import { changeLanguage } from '@/lib/i18n'
import { todayYmd } from '@/utils/dates'
import ar from '@/locales/ar.json'
import { createFakeApi, fail, makeNode, makeSession, pageOf, reply } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell } from '../stubs'

const NO_MODULE = []
const EMPLOYEE = { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }
const MANAGER = { role: 'MANAGER', orgUnitId: 'unit-sales' }
const ADMIN = { role: 'ADMIN', orgUnitId: null }
const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null }

// The owner's approved wording, written out on purpose: the tests must fail if a locale edit changes it, not follow the edit.
const VOIDED_MESSAGE = 'Your checkout was cancelled because it occurred shortly after check-in. Your attendance session was voided. You can check in again once.'
const VOIDED_MESSAGE_AR = 'تم إلغاء تسجيل الخروج لأن العملية حدثت بعد وقت قصير من تسجيل الدخول. تم إلغاء جلسة الحضور، ويمكنك تسجيل الدخول مجدداً مرة واحدة.'
const attendanceCalls = (api) => api.calls.filter((call) => call.path.startsWith('/attendance'))

afterEach(async () => {
  await changeLanguage('en') // the language is module-level state: a test that switched it must not leak into the next
})

/** A member's backend where a check-out within the threshold is VOIDED: the session is closed and voided, excluded from every list, and nothing is open afterwards. */
function voidingApi(shape) {
  const api = stubShell(createFakeApi())
  let sessions = []
  api.get('/attendance/me', ({ query }) => pageOf(sessions.slice(0, Number(query.limit ?? 20))))
  api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
  api.post('/attendance/check-in', () => {
    const session = makeSession({ id: `s${Date.now()}`, userId: 'user-me', workDate: `${todayYmd()}T00:00:00.000Z`, checkInAt: new Date().toISOString(), checkOutAt: null, orgUnitId: 'unit-sales' })
    sessions = [session]
    return reply(201, session)
  })
  api.post('/attendance/check-out', () => {
    const answer = { ...sessions[0], checkOutAt: new Date().toISOString(), voided: true, voidedAt: new Date().toISOString(), voidReason: 'ACCIDENTAL_CHECK_OUT' }
    sessions = [] // voided sessions are excluded from /attendance/me
    return shape === 'manager' ? { voided: true } : answer // a manager's answer is exactly this: no session fields at all
  })
  return api
}

const card = () => screen.getByRole('region', { name: /my status/i })

async function checkInThenOut(user) {
  await user.click(await screen.findByRole('button', { name: /^check in$/i }))
  await user.click(await screen.findByRole('button', { name: /^check out$/i }))
}

describe('a voided check-out is not a check-out', () => {
  test.each([
    ['EMPLOYEE (the answer also carries the voided session, voidedAt and voidReason)', EMPLOYEE, 'employee'],
    ['MANAGER (the answer is exactly { voided: true })', MANAGER, 'manager'],
  ])('%s: the owner\'s sentence is shown on the card, no success is claimed, and check-in is offered again', async (_label, session, shape) => {
    const api = voidingApi(shape)
    renderApp({ route: '/', session, api })
    const user = userEvent.setup()
    await checkInThenOut(user)

    // the card says it, in the owner's words: the session was voided and exactly one retry is left
    expect(await within(card()).findByText(VOIDED_MESSAGE)).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByText(VOIDED_MESSAGE)).toHaveLength(2)) // the notice on the card AND a warning toast

    // the session is never presented as still open or available, and the retry rule is said once (inside the approved sentence), not twice
    expect(screen.queryByText(/still available|work session is/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/one retry is allowed/i)).not.toBeInTheDocument()

    // never a success, never "recorded today", never the voided session's own data
    expect(screen.queryByText('You are checked out.')).not.toBeInTheDocument()
    expect(screen.queryByText(/today's attendance is recorded|today's session is recorded|one session is recorded per day/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/ACCIDENTAL_CHECK_OUT|voidReason|voidedAt/i)).not.toBeInTheDocument()

    // the card follows the backend's state after the refetch: no open session, check-in is offered again
    expect(await within(card()).findByText(/you are not checked in/i)).toBeInTheDocument()
    expect(within(card()).getByRole('button', { name: /^check in$/i })).toBeInTheDocument()
    expect(within(card()).queryByRole('button', { name: /^check out$/i })).not.toBeInTheDocument()
    expect(api.callsTo('POST', '/attendance/check-out')).toHaveLength(1)
    expect(api.callsTo('GET', '/attendance/me').length).toBeGreaterThan(2) // refetched after the check-out
    expect(api.calls.some((call) => JSON.stringify(call.query ?? {}).includes('includeVoided'))).toBe(false)
  })

  test('the notice stays until dismissed or the next action: checking in again clears it and reports the check-in', async () => {
    const api = voidingApi('employee')
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    await checkInThenOut(user)
    expect(await within(card()).findByText(VOIDED_MESSAGE)).toBeInTheDocument()

    await user.click(within(card()).getByRole('button', { name: /dismiss/i }))
    expect(within(card()).queryByText(VOIDED_MESSAGE)).not.toBeInTheDocument()

    // and the next action clears a notice that was not dismissed
    await user.click(await within(card()).findByRole('button', { name: /^check in$/i }))
    await user.click(await within(card()).findByRole('button', { name: /^check out$/i }))
    expect(await within(card()).findByText(VOIDED_MESSAGE)).toBeInTheDocument()
    await user.click(await within(card()).findByRole('button', { name: /^check in$/i }))
    await waitFor(() => expect(within(card()).queryByText(VOIDED_MESSAGE)).not.toBeInTheDocument())
    expect(await screen.findByText('You are checked in.')).toBeInTheDocument()
  })

  test('an ordinary answer (voided: false) is a normal check-out: the success is shown, today is recorded, and there is no notice', async () => {
    const api = stubShell(createFakeApi())
    let sessions = []
    api.get('/attendance/me', () => pageOf(sessions))
    api.post('/attendance/check-in', () => {
      sessions = [makeSession({ id: 's1', workDate: `${todayYmd()}T00:00:00.000Z`, checkInAt: new Date().toISOString(), checkOutAt: null, orgUnitId: 'unit-sales' })]
      return reply(201, sessions[0])
    })
    api.post('/attendance/check-out', () => {
      sessions = [{ ...sessions[0], checkOutAt: new Date().toISOString(), voided: false }]
      return sessions[0]
    })
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    await checkInThenOut(user)

    expect(await screen.findByText('You are checked out.')).toBeInTheDocument()
    expect(await within(card()).findByText(/today's attendance is recorded/i)).toBeInTheDocument()
    expect(screen.queryByText(VOIDED_MESSAGE)).not.toBeInTheDocument()
  })

  test('a forgotten session closed by the system is still reported as such when the answer says voided: false', async () => {
    const open = makeSession({ id: 's-old', workDate: '2026-12-01T00:00:00.000Z', checkInAt: '2026-12-01T08:00:00.000Z', checkOutAt: null })
    const api = stubShell(createFakeApi())
    api.get('/attendance/me', () => pageOf([open]))
    api.post('/attendance/check-out', () => ({ ...open, checkOutAt: '2026-12-01T16:00:00.000Z', autoClosed: true, voided: false }))
    renderApp({ route: '/', session: EMPLOYEE, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^check out$/i }))
    expect(await screen.findByText(/the system closed it automatically/i)).toBeInTheDocument()
    expect(screen.queryByText(VOIDED_MESSAGE)).not.toBeInTheDocument()
  })

  test('the voided wording is available in Arabic', async () => {
    await changeLanguage('ar')
    const api = voidingApi('manager')
    renderApp({ route: '/', session: MANAGER, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: ar.attendance.checkIn }))
    await user.click(await screen.findByRole('button', { name: ar.attendance.checkOut }))
    const region = await screen.findByRole('region', { name: ar.attendance.myStatus })
    expect(await within(region).findByText(VOIDED_MESSAGE_AR)).toBeInTheDocument()
    expect(ar.attendance.voided.message).toBe(VOIDED_MESSAGE_AR) // the locale file itself carries the approved text
    expect(screen.queryByText(/لا تزال متاحة|جلسة عملك/)).not.toBeInTheDocument() // the old "still available" claim is gone
    expect(screen.queryByText(ar.attendance.checkedOutToast)).not.toBeInTheDocument()
    // check-in is offered again, check-out is not: nothing is presented as an open session
    expect(await within(region).findByRole('button', { name: ar.attendance.checkIn })).toBeInTheDocument()
    expect(within(region).queryByRole('button', { name: ar.attendance.checkOut })).not.toBeInTheDocument()
  })
})

describe('the Attendance module is not available to the organization', () => {
  test.each([
    ['EMPLOYEE', EMPLOYEE, ['My attendance'], /my unit/i],
    ['MANAGER', MANAGER, ['My attendance', 'Team attendance'], /active users by role/i],
    ['ADMIN', ADMIN, ['Team attendance'], /active users by role/i],
  ])('a %s has no attendance entry in the navigation, and the dashboard asks for no attendance', async (_role, session, labels, loaded) => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/', session: { ...session, modules: NO_MODULE }, api })
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
    expect(await screen.findByText(loaded)).toBeInTheDocument() // the dashboard is loaded
    for (const label of labels) expect(screen.queryByRole('link', { name: label })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /^my profile$/i })).toBeInTheDocument() // the rest of the navigation is untouched
    expect(screen.queryByRole('region', { name: /my status/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/present today|checked in now|check-ins, last 7 days|checked in right now|hours per day|recent sessions/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /check in|check out/i })).not.toBeInTheDocument()
    expect(attendanceCalls(api)).toHaveLength(0)
  })

  test('the unit and user figures, which are core, are still there without the module', async () => {
    const employee = stubShell(createFakeApi())
    employee.get('/org-units/:id', ({ params }) => ({ id: params.id, name: 'Sales', parentId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', parent: null, _count: { children: 0, users: 3 } }))
    renderApp({ route: '/', session: { ...EMPLOYEE, modules: NO_MODULE }, api: employee })
    expect(await screen.findByText('Sales')).toBeInTheDocument()
    expect(attendanceCalls(employee)).toHaveLength(0)

    const admin = stubShell(createFakeApi())
    renderApp({ route: '/', session: { ...ADMIN, modules: NO_MODULE }, api: admin })
    expect(await screen.findByText(/active users by role/i)).toBeInTheDocument()
    expect(screen.getByText('Organizational units')).toBeInTheDocument()
    expect(attendanceCalls(admin)).toHaveLength(0)
  })

  test('with the module, every one of those is offered (the control of the test above)', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/', session: { ...MANAGER, modules: ['ATTENDANCE'] }, api })
    expect(await screen.findByRole('link', { name: 'My attendance' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Team attendance' })).toBeInTheDocument()
    expect(await screen.findByText(/checked in right now/i)).toBeInTheDocument()
  })

  test.each([
    ['/attendance', 'EMPLOYEE', EMPLOYEE],
    ['/attendance', 'MANAGER', MANAGER],
    ['/attendance/team', 'MANAGER', MANAGER],
    ['/attendance/team', 'ADMIN', ADMIN],
  ])('opening %s directly as a %s shows the explanation and makes no attendance request', async (route, _role, session) => {
    const api = stubShell(createFakeApi())
    renderApp({ route, session: { ...session, modules: NO_MODULE }, api })
    expect(await screen.findByText(/attendance is not available to your organization/i)).toBeInTheDocument()
    expect(screen.getByText('Module not available')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /check again/i })).toBeInTheDocument()
    expect(screen.queryByText(/access denied/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^check in$/i })).not.toBeInTheDocument()
    expect(attendanceCalls(api)).toHaveLength(0)
  })

  test.each([
    ['/attendance', 'ADMIN', ADMIN],
    ['/attendance', 'SUPER_ADMIN', SUPER],
    ['/attendance/team', 'EMPLOYEE', EMPLOYEE],
    ['/attendance/team', 'SUPER_ADMIN', SUPER],
  ])('a role without the ability for %s (%s) is told "access denied", never about modules', async (route, _role, session) => {
    const api = stubShell(createFakeApi())
    renderApp({ route, session: { ...session, modules: NO_MODULE }, api })
    expect(await screen.findByText(/access denied/i)).toBeInTheDocument()
    expect(screen.queryByText(/not available to your organization/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /check again/i })).not.toBeInTheDocument()
  })

  test('"Check again" re-reads the session: still unavailable says so; once the module is on, the page is released and loads', async () => {
    const api = stubShell(createFakeApi())
    let modules = []
    api.get('/auth/me', () => ({ user: { id: 'user-me', role: 'EMPLOYEE', orgUnitId: 'unit-sales', isActive: true, mustChangePassword: false, organization: { setupComplete: true }, modules } }))
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
    renderApp({ route: '/attendance', session: { ...EMPLOYEE, modules: NO_MODULE }, api })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: /check again/i }))
    expect(await screen.findByText(/attendance is still not available/i)).toBeInTheDocument()
    expect(api.callsTo('GET', '/auth/me').length).toBeGreaterThan(0)
    expect(attendanceCalls(api)).toHaveLength(0)

    modules = ['ATTENDANCE'] // the platform administrator switched it on meanwhile
    await user.click(screen.getByRole('button', { name: /check again/i }))
    expect(await screen.findByRole('heading', { name: 'My attendance', level: 1 })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /^check in$/i })).toBeInTheDocument()
    expect(screen.queryByText(/attendance is not available to your organization/i)).not.toBeInTheDocument()
    expect(api.callsTo('GET', '/attendance/me').length).toBeGreaterThan(0)
  })

  test('a refusal in the middle of a session (MODULE_NOT_AVAILABLE) ends in the same state, not in "access denied" or a generic failure', async () => {
    const api = stubShell(createFakeApi())
    let modules = ['ATTENDANCE']
    api.get('/auth/me', () => ({ user: { id: 'user-me', role: 'EMPLOYEE', orgUnitId: 'unit-sales', isActive: true, mustChangePassword: false, organization: { setupComplete: true }, modules } }))
    api.get('/org-units/tree', () => [])
    api.get('/attendance/me', () => {
      modules = [] // the platform administrator withdrew the module while this page was open
      return fail(403, 'MODULE_NOT_AVAILABLE', 'This module is not available to your organization')
    })
    renderApp({ route: '/attendance', session: { ...EMPLOYEE, modules: ['ATTENDANCE'] }, api })
    expect(await screen.findByText(/attendance is not available to your organization/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /check again/i })).toBeInTheDocument()
    expect(screen.queryByText(/access denied/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'My attendance' })).not.toBeInTheDocument() // and the navigation follows
  })

  test('MODULE_CHECK_FAILED is a translated, retryable error: the module is not declared unavailable', async () => {
    const api = stubShell(createFakeApi())
    let failing = true
    api.get('/attendance/me', () => (failing ? fail(500, 'MODULE_CHECK_FAILED', 'Whether the module is available could not be checked') : pageOf([])))
    api.get('/org-units/tree', () => [])
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    const user = userEvent.setup()
    expect(await screen.findAllByText(/could not be checked/i)).not.toHaveLength(0)
    expect(screen.queryByText(/attendance is not available to your organization/i)).not.toBeInTheDocument()
    failing = false
    // the card, the list and the summary each have their own retry: use them until the page has recovered
    await waitFor(async () => {
      const retries = screen.queryAllByRole('button', { name: /try again/i })
      if (retries.length) await user.click(retries[0])
      expect(screen.queryAllByRole('button', { name: /try again/i })).toHaveLength(0)
    })
    expect(await screen.findByRole('button', { name: /^check in$/i })).toBeInTheDocument()
  })

  test('the explanation is available in Arabic', async () => {
    await changeLanguage('ar')
    const api = stubShell(createFakeApi())
    renderApp({ route: '/attendance', session: { ...EMPLOYEE, modules: NO_MODULE }, api })
    expect(await screen.findByText(ar.attendance.moduleUnavailable.text)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: ar.attendance.moduleUnavailable.checkAgain })).toBeInTheDocument()
    expect(attendanceCalls(api)).toHaveLength(0)
  })

  test('a user\'s details page has no attendance history and asks for none, while everything else on it stays', async () => {
    const api = stubShell(createFakeApi())
    api.get('/users/:id', ({ params }) => ({ id: params.id, name: 'Eve Employee', email: 'eve@example.com', role: 'EMPLOYEE', isActive: true, orgUnitId: 'unit-sales', mustChangePassword: false, createdAt: '2026-01-05T08:00:00.000Z', updatedAt: '2026-01-05T08:00:00.000Z' }))
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
    renderApp({ route: '/users/user-eve', session: { ...ADMIN, modules: NO_MODULE }, api })
    expect(await screen.findByRole('heading', { name: 'Eve Employee' })).toBeInTheDocument()
    expect(await screen.findByText('Sales')).toBeInTheDocument()
    expect(screen.queryByText(/attendance history/i)).not.toBeInTheDocument()
    expect(attendanceCalls(api)).toHaveLength(0)
  })

  test('with the module the same page shows and requests the history (the control of the test above)', async () => {
    const api = stubShell(createFakeApi())
    api.get('/users/:id', ({ params }) => ({ id: params.id, name: 'Eve Employee', email: 'eve@example.com', role: 'EMPLOYEE', isActive: true, orgUnitId: 'unit-sales', mustChangePassword: false, createdAt: '2026-01-05T08:00:00.000Z', updatedAt: '2026-01-05T08:00:00.000Z' }))
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
    renderApp({ route: '/users/user-eve', session: ADMIN, api })
    expect(await screen.findByText(/attendance history/i)).toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/attendance').length).toBeGreaterThan(0))
  })
})

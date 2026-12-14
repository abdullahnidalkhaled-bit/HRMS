import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { useTransferEmployee } from '@/features/transfers/hooks'
import { changeLanguage } from '@/lib/i18n'
import { qk, queryClient } from '@/lib/queryClient'
import { sessionStore } from '@/lib/session'
import ar from '@/locales/ar.json'
import { createFakeApi, fail, makeNode, makeUser, pageOf } from '../fakeApi'
import { renderApp, renderWithProviders } from '../render'
import { stubShell, tree } from '../stubs'

const MANAGER = { role: 'MANAGER', orgUnitId: 'unit-hq' }
const ADMIN = { role: 'ADMIN', orgUnitId: null }
const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null }
const EMPLOYEE = { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }

const employee = makeUser({ id: 'emp-1', name: 'Eve Employee', email: 'eve@example.com', role: 'EMPLOYEE', orgUnitId: 'unit-sales' })
const inactiveEmployee = makeUser({ id: 'emp-2', name: 'Ivan Idle', email: 'ivan@example.com', role: 'EMPLOYEE', isActive: false, orgUnitId: 'unit-gone' })
const adminAccount = makeUser({ id: 'adm-2', name: 'Other Admin', email: 'other@example.com', role: 'ADMIN', orgUnitId: null })
// what a MANAGER receives for ANOTHER manager of their subtree: id, name, e-mail, role and status; the other fields are ABSENT, not null
const limitedManager = { id: 'mgr-2', name: 'Max Manager', email: 'max@example.com', role: 'MANAGER', isActive: true }
// a full record of a manager who happens to have no unit (a null is a fact, an absent field is not)
const unitlessManager = makeUser({ id: 'mgr-3', name: 'Nina Nounit', email: 'nina@example.com', role: 'MANAGER', orgUnitId: null })
const myself = makeUser({ id: 'user-me', name: 'Me Myself', email: 'me@example.com', role: 'MANAGER', orgUnitId: 'unit-hq' })

const attendanceCalls = (api) => api.calls.filter((call) => call.path.startsWith('/attendance'))
const rowOf = async (name) => (await screen.findAllByText(name))[0].closest('tr')

afterEach(async () => {
  vi.useRealTimers()
  await changeLanguage('en') // the language is module-level state: a test that switched it must not leak into the next
})

/** The backend of the people pages for a MANAGER: their tree, the people of their scope, and a person by id (404 for anybody else). */
function peopleApi(users) {
  const api = stubShell(createFakeApi())
  api.get('/org-units/tree', () => tree())
  api.get('/users', () => pageOf(users))
  api.get('/users/:id', ({ params }) => users.find((u) => u.id === params.id) ?? fail(404, 'NOT_FOUND', 'The requested item was not found'))
  return api
}

const openActions = async (user, name) => user.click((await screen.findAllByRole('button', { name: new RegExp(`actions for ${name}`, 'i') }))[0])
const confirmDialog = () => screen.findByRole('alertdialog')

describe('a limited record: another manager as a MANAGER sees them', () => {
  test('the list never says "No unit" for a unit that is merely not shown, and a real null stays "No unit"', async () => {
    const api = peopleApi([employee, limitedManager, unitlessManager])
    renderApp({ route: '/users', session: MANAGER, api })

    const limited = await rowOf('Max Manager')
    expect(within(limited).getByText('Unit not shown to you')).toBeInTheDocument()
    expect(within(limited).queryByText('No unit')).not.toBeInTheDocument()
    expect(within(limited).queryByText(/must change password/i)).not.toBeInTheDocument()
    expect(within(limited).getByText('—')).toBeInTheDocument() // the creation date is not shown to this caller: a dash, not an invented date

    const unitless = await rowOf('Nina Nounit')
    expect(within(unitless).getByText('No unit')).toBeInTheDocument() // the backend said null: this manager really has no unit
    expect(within(unitless).queryByText('Unit not shown to you')).not.toBeInTheDocument()

    const full = await rowOf('Eve Employee')
    expect(within(full).getByText('Head Office / Sales')).toBeInTheDocument()
  })

  test('the details page: neutral unit label, dashes for the dates, no password pill, a one-line note, and NO attendance request for another manager', async () => {
    const api = peopleApi([limitedManager])
    renderApp({ route: '/users/mgr-2', session: MANAGER, api })
    expect(await screen.findByRole('heading', { level: 1, name: 'Max Manager' })).toBeInTheDocument()

    expect(screen.getByText('Unit not shown to you')).toBeInTheDocument()
    expect(screen.queryByText('No unit')).not.toBeInTheDocument()
    expect(screen.getByText(/you can see only the basic details of this manager/i)).toBeInTheDocument()
    expect(screen.queryByText(/must change password/i)).not.toBeInTheDocument()
    const created = screen.getByText('Created').closest('div')
    expect(within(created).getByText('—')).toBeInTheDocument()
    expect(within(screen.getByText('Last updated').closest('div')).getByText('—')).toBeInTheDocument()

    expect(screen.queryByRole('heading', { name: /attendance history/i })).not.toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/org-units/tree').length).toBeGreaterThan(0)) // the page is settled
    expect(attendanceCalls(api)).toHaveLength(0)
    // and nothing to do to them: not an employee, so neither status action nor any other
    expect(screen.queryByRole('button', { name: /deactivate|activate|^edit$|reset password|transfer/i })).not.toBeInTheDocument()
  })

  test('a full record of a manager is a full record: no note, and attendance is requested for the manager\'s OWN page', async () => {
    const api = peopleApi([myself])
    renderApp({ route: '/users/user-me', session: { ...MANAGER, id: 'user-me' }, api })
    expect(await screen.findByRole('heading', { level: 1, name: 'Me Myself' })).toBeInTheDocument()
    expect(screen.queryByText(/you can see only the basic details/i)).not.toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/attendance').length).toBeGreaterThan(0))
    expect(api.callsTo('GET', '/attendance')[0].query).toMatchObject({ userId: 'user-me' })
    expect(await screen.findByRole('heading', { name: /attendance history/i })).toBeInTheDocument()
  })

  test('attendance is still requested for an EMPLOYEE of the subtree (a MANAGER) and for any account an ADMIN opens', async () => {
    const asManager = peopleApi([employee])
    renderApp({ route: '/users/emp-1', session: MANAGER, api: asManager })
    await waitFor(() => expect(asManager.callsTo('GET', '/attendance').length).toBeGreaterThan(0))
    expect(asManager.callsTo('GET', '/attendance')[0].query).toMatchObject({ userId: 'emp-1' })

    const asAdmin = peopleApi([{ ...limitedManager, orgUnitId: 'unit-sales' }])
    renderApp({ route: '/users/mgr-2', session: ADMIN, api: asAdmin })
    await waitFor(() => expect(asAdmin.callsTo('GET', '/attendance').length).toBeGreaterThan(0))
    expect(asAdmin.callsTo('GET', '/attendance')[0].query).toMatchObject({ userId: 'mgr-2' })
  })

  test('the wording exists in Arabic', async () => {
    await changeLanguage('ar')
    const api = peopleApi([limitedManager])
    renderApp({ route: '/users/mgr-2', session: MANAGER, api })
    expect(await screen.findByText(ar.common.unitNotShown)).toBeInTheDocument()
    expect(screen.getByText(ar.users.limitedRecordNote)).toBeInTheDocument()
    expect(screen.queryByText(ar.common.noUnit)).not.toBeInTheDocument()
  })
})

describe('a MANAGER activates and deactivates the employees of their subtree', () => {
  test('the row action is offered only for an employee: not for another manager, not for themselves, and nothing else comes with it', async () => {
    const api = peopleApi([employee, limitedManager, myself, adminAccount])
    renderApp({ route: '/users', session: { ...MANAGER, id: 'user-me' }, api })
    const user = userEvent.setup()
    expect(screen.queryByRole('button', { name: /add user/i })).not.toBeInTheDocument()

    await openActions(user, 'Eve Employee')
    expect(await screen.findByRole('menuitem', { name: /view details/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /^deactivate$/i })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /^edit$|reset password/i })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    for (const name of ['Max Manager', 'Me Myself', 'Other Admin']) {
      await openActions(user, name)
      expect(await screen.findByRole('menuitem', { name: /view details/i })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: /deactivate|activate|^edit$|reset password/i })).not.toBeInTheDocument()
      await user.keyboard('{Escape}')
    }
  })

  test('deactivating asks first, then sends PATCH { isActive: false } (never DELETE), says so, and reloads the users and the unit counts', async () => {
    const api = peopleApi([employee])
    api.patch('/users/:id', ({ params, body }) => makeUser({ ...employee, id: params.id, ...body }))
    renderApp({ route: '/users', session: MANAGER, api })
    const user = userEvent.setup()
    await openActions(user, 'Eve Employee')
    await user.click(await screen.findByRole('menuitem', { name: /^deactivate$/i }))
    const dialog = await confirmDialog()
    expect(within(dialog).getByText(/deactivate eve employee\?/i)).toBeInTheDocument()
    expect(api.callsTo('PATCH', '/users/emp-1')).toHaveLength(0) // nothing before the confirmation

    const listsBefore = api.callsTo('GET', '/users').length
    const treesBefore = api.callsTo('GET', '/org-units/tree').length
    await user.click(within(dialog).getByRole('button', { name: /^deactivate$/i }))

    await waitFor(() => expect(api.callsTo('PATCH', '/users/emp-1')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-1')[0].body).toEqual({ isActive: false })
    expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
    expect(await screen.findByText('Eve Employee was deactivated.')).toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/users').length).toBeGreaterThan(listsBefore))
    await waitFor(() => expect(api.callsTo('GET', '/org-units/tree').length).toBeGreaterThan(treesBefore))
  })

  test('re-activating sends PATCH { isActive: true } and NOTHING else: no unit is asked for, even when the employee\'s unit is no longer in the tree', async () => {
    const api = peopleApi([inactiveEmployee])
    api.patch('/users/:id', ({ params, body }) => makeUser({ ...inactiveEmployee, id: params.id, ...body }))
    renderApp({ route: '/users', session: MANAGER, api })
    const user = userEvent.setup()
    await openActions(user, 'Ivan Idle')
    await user.click(await screen.findByRole('menuitem', { name: /^activate$/i }))
    const dialog = await confirmDialog()
    expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument() // choosing a unit is an administrator's act
    expect(within(dialog).queryByText(/unit was deactivated/i)).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /^activate$/i })).toBeEnabled()
    await user.click(within(dialog).getByRole('button', { name: /^activate$/i }))

    await waitFor(() => expect(api.callsTo('PATCH', '/users/emp-2')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-2')[0].body).toEqual({ isActive: true })
    expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
    expect(await screen.findByText('Ivan Idle was activated.')).toBeInTheDocument()
  })

  test('the employee\'s details page has the same action, with the same confirmation and the same request', async () => {
    const api = peopleApi([employee])
    api.patch('/users/:id', ({ params, body }) => makeUser({ ...employee, id: params.id, ...body }))
    renderApp({ route: '/users/emp-1', session: MANAGER, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^deactivate$/i }))
    const dialog = await confirmDialog()
    await user.click(within(dialog).getByRole('button', { name: /^deactivate$/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/users/emp-1')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-1')[0].body).toEqual({ isActive: false })
    expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
    expect(await screen.findByText('Eve Employee was deactivated.')).toBeInTheDocument()
    // the manager is still offered nothing else on that page
    expect(screen.queryByRole('button', { name: /^edit$|reset password|^transfer$/i })).not.toBeInTheDocument()
  })

  test('a manager has no status action on their own page or on another manager\'s', async () => {
    const own = peopleApi([myself])
    renderApp({ route: '/users/user-me', session: { ...MANAGER, id: 'user-me' }, api: own })
    expect(await screen.findByRole('heading', { level: 1, name: 'Me Myself' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /deactivate|^activate$/i })).not.toBeInTheDocument()
  })

  test.each([
    ['403: the employee is outside the subtree (or left it)', () => fail(403, 'FORBIDDEN', 'forbidden'), /you are not allowed to do this/i],
    ['404: the account is gone, or is another Organization\'s', () => fail(404, 'NOT_FOUND', 'not found'), /requested item was not found/i],
    ['400 validation', () => fail(400, 'VALIDATION_ERROR', 'invalid', [{ field: 'isActive', message: 'invalid' }]), /submitted information is not valid/i],
    ['no answer at all (the network)', () => { throw new AxiosError('Network Error', 'ERR_NETWORK') }, /server cannot be reached/i],
  ])('a refusal is explained and the list is reloaded: %s', async (_label, handler, expected) => {
    const api = peopleApi([employee])
    api.patch('/users/:id', handler)
    renderApp({ route: '/users', session: MANAGER, api })
    const user = userEvent.setup()
    await openActions(user, 'Eve Employee')
    await user.click(await screen.findByRole('menuitem', { name: /^deactivate$/i }))
    const listsBefore = api.callsTo('GET', '/users').length
    await user.click(within(await confirmDialog()).getByRole('button', { name: /^deactivate$/i }))
    expect(await screen.findByText(expected)).toBeInTheDocument()
    expect(screen.queryByText(/was deactivated/i)).not.toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/users').length).toBeGreaterThan(listsBefore)) // what was on screen is checked again
  })

  test('400 INVALID_ORG_UNIT on a re-activation says an administrator has to place the employee (not the administrator-facing "selected unit" message)', async () => {
    const api = peopleApi([inactiveEmployee])
    api.patch('/users/:id', () => fail(400, 'INVALID_ORG_UNIT', 'The selected unit does not exist, is not active, or belongs to another Organization.'))
    renderApp({ route: '/users', session: MANAGER, api })
    const user = userEvent.setup()
    await openActions(user, 'Ivan Idle')
    await user.click(await screen.findByRole('menuitem', { name: /^activate$/i }))
    await user.click(within(await confirmDialog()).getByRole('button', { name: /^activate$/i }))
    expect(await screen.findByText(/an administrator must place the employee in an active unit first/i)).toBeInTheDocument()
    expect(screen.queryByText(/the selected unit does not exist/i)).not.toBeInTheDocument()
    expect(api.callsTo('PATCH', '/users/emp-2')[0].body).toEqual({ isActive: true })
  })

  test('the message exists in Arabic', async () => {
    await changeLanguage('ar')
    const api = peopleApi([inactiveEmployee])
    api.patch('/users/:id', () => fail(400, 'INVALID_ORG_UNIT', 'x'))
    renderApp({ route: '/users', session: MANAGER, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: new RegExp(`${ar.users.actionsFor.split('{{')[0].trim()}`) }))[0])
    await user.click(await screen.findByRole('menuitem', { name: ar.users.activate }))
    await user.click(within(await confirmDialog()).getByRole('button', { name: ar.users.activate }))
    expect(await screen.findByText(ar.users.unitInactiveAskAdministrator)).toBeInTheDocument()
  })
})

describe('everybody else is unchanged', () => {
  test('an ADMIN deactivates with DELETE (never PATCH { isActive: false }) and re-activates with PATCH, naming a unit only when one had to be chosen', async () => {
    const api = peopleApi([employee, inactiveEmployee])
    api.delete('/users/:id', ({ params }) => makeUser({ ...employee, id: params.id, isActive: false }))
    api.patch('/users/:id', ({ params, body }) => makeUser({ ...inactiveEmployee, id: params.id, ...body }))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()

    await openActions(user, 'Eve Employee')
    expect(await screen.findByRole('menuitem', { name: /^edit$/i })).toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: /^deactivate$/i }))
    await user.click(within(await confirmDialog()).getByRole('button', { name: /^deactivate$/i }))
    await waitFor(() => expect(api.callsTo('DELETE', '/users/emp-1')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-1')).toHaveLength(0)

    await openActions(user, 'Ivan Idle')
    await user.click(await screen.findByRole('menuitem', { name: /^activate$/i }))
    const dialog = await confirmDialog()
    expect(await within(dialog).findByText(/unit was deactivated/i)).toBeInTheDocument() // an administrator IS asked for a unit
    expect(within(dialog).getByRole('button', { name: /^activate$/i })).toBeDisabled()
    await user.click(within(dialog).getByRole('combobox', { name: /organizational unit/i }))
    await user.click(await screen.findByRole('option', { name: /Head Office \/ Operations/ }))
    await user.click(within(dialog).getByRole('button', { name: /^activate$/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/users/emp-2')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-2')[0].body).toEqual({ isActive: true, orgUnitId: 'unit-ops' })
  })

  test('an EMPLOYEE has no status action on their own page, and the people list is not theirs to open', async () => {
    const api = peopleApi([{ ...employee, id: 'user-me', name: 'Me Myself' }])
    renderApp({ route: '/users/user-me', session: { ...EMPLOYEE, id: 'user-me' }, api })
    expect(await screen.findByRole('heading', { level: 1, name: 'Me Myself' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /deactivate|^activate$/i })).not.toBeInTheDocument()

    const list = peopleApi([employee])
    renderApp({ route: '/users', session: EMPLOYEE, api: list })
    expect(await screen.findByText(/access denied/i)).toBeInTheDocument()
    expect(list.callsTo('GET', '/users')).toHaveLength(0)
  })

  test('a SUPER_ADMIN deactivates an administrator with DELETE and is never offered the manager\'s PATCH action', async () => {
    const api = stubShell(createFakeApi())
    api.get('/users', () => pageOf([adminAccount]))
    api.delete('/users/:id', ({ params }) => makeUser({ ...adminAccount, id: params.id, isActive: false }))
    api.patch('/users/:id', () => fail(500, 'SHOULD_NOT_BE_CALLED', 'no'))
    renderApp({ route: '/users', session: SUPER, api })
    const user = userEvent.setup()
    await openActions(user, 'Other Admin')
    await user.click(await screen.findByRole('menuitem', { name: /^deactivate$/i }))
    await user.click(within(await confirmDialog()).getByRole('button', { name: /^deactivate$/i }))
    await waitFor(() => expect(api.callsTo('DELETE', '/users/adm-2')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/adm-2')).toHaveLength(0)
  })
})

describe('the session is read again when the tab comes back', () => {
  const setVisibility = (state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  afterEach(() => {
    setVisibility('visible')
    delete document.visibilityState // back to the platform's own value
  })

  const meOf = (orgUnitId) => ({ user: { id: 'user-me', role: 'MANAGER', orgUnitId, isActive: true, mustChangePassword: false, organization: { setupComplete: true }, modules: ['ATTENDANCE'] } })

  test('a changed unit is picked up and everything cached for the old one is read again; an unchanged session reloads nothing', async () => {
    const api = peopleApi([employee])
    let unit = 'unit-hq'
    api.get('/auth/me', () => meOf(unit))
    renderApp({ route: '/users', session: { ...MANAGER, id: 'user-me' }, api })
    expect((await screen.findAllByText('Eve Employee')).length).toBeGreaterThan(0)
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(1)) // the boot read

    // an unchanged answer: the session is re-read, nothing cached is thrown away
    const listsBefore = api.callsTo('GET', '/users').length
    setVisibility('visible')
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(api.callsTo('GET', '/users')).toHaveLength(listsBefore)

    // an administrator moved the manager to another unit meanwhile: the next read (after the throttle) sees it
    unit = 'unit-sales'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    setVisibility('visible')
    await waitFor(() => expect(sessionStore.get().user.orgUnitId).toBe('unit-sales'))
    await waitFor(() => expect(api.callsTo('GET', '/users').length).toBeGreaterThan(listsBefore)) // the scope changed: the list is asked for again
  })

  test('at most once per 60 seconds, never while hidden, never without a session', async () => {
    const api = peopleApi([employee])
    api.get('/auth/me', () => meOf('unit-hq'))
    vi.useFakeTimers({ toFake: ['Date'] })
    renderApp({ route: '/users', session: { ...MANAGER, id: 'user-me' }, api })
    expect((await screen.findAllByText('Eve Employee')).length).toBeGreaterThan(0)
    const reads = () => api.callsTo('GET', '/auth/me').length
    const boot = reads()

    setVisibility('hidden')
    expect(reads()).toBe(boot) // going away asks for nothing

    setVisibility('visible')
    await waitFor(() => expect(reads()).toBe(boot + 1))
    setVisibility('visible')
    setVisibility('visible')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads()).toBe(boot + 1) // flipping back and forth within a minute is one read

    vi.setSystemTime(Date.now() + 59_000)
    setVisibility('visible')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads()).toBe(boot + 1)

    vi.setSystemTime(Date.now() + 2_000) // 61 s since the last one
    setVisibility('visible')
    await waitFor(() => expect(reads()).toBe(boot + 2))

    const anonymous = createFakeApi()
    renderApp({ route: '/login', api: anonymous })
    expect(await screen.findByRole('button', { name: /sign in/i })).toBeInTheDocument()
    setVisibility('visible')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(anonymous.callsTo('GET', '/auth/me')).toHaveLength(0)
  })
})

describe('what a transfer or an assignment refreshes, and how the list is read', () => {
  test('a transfer invalidates the users, the units, the transfer and assignment histories and the attendance', async () => {
    const api = createFakeApi()
    api.post('/users/:id/transfer', ({ params }) => ({ changed: true, userId: params.id }))
    const keys = {
      users: qk.users.list({ page: 1 }),
      orgUnits: qk.orgUnits.tree(),
      transfers: qk.transfers.history('emp-1', {}),
      assignments: qk.managerAssignments.history('mgr-1', {}),
      attendance: qk.attendance.team({ page: 1 }),
    }
    function Probe() {
      const transfer = useTransferEmployee()
      return <button onClick={() => transfer.mutate({ id: 'emp-1', body: { orgUnitId: 'unit-ops' } })}>transfer now</button>
    }
    renderWithProviders(<Probe />)
    for (const key of Object.values(keys)) queryClient.setQueryData(key, { cached: true })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /transfer now/i }))
    await waitFor(() => expect(api.callsTo('POST', '/users/emp-1/transfer')).toHaveLength(1))
    for (const [name, key] of Object.entries(keys)) {
      await waitFor(() => expect([name, queryClient.getQueryState(key).isInvalidated]).toEqual([name, true]))
    }
  })

  test('search, filters and paging are the backend\'s: the page asks for them and shows what comes back, with the backend\'s total, and filters nothing itself', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => tree())
    // the backend answers page 2 of 57 for the search "zed": the rows do NOT contain "zed" and the UI must not hide them
    api.get('/users', () => pageOf([employee, limitedManager], { page: 2, limit: 10, total: 57 }))
    renderApp({ route: '/users?page=2&limit=10&q=zed&status=active', session: MANAGER, api })
    expect((await screen.findAllByText('Eve Employee')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('Max Manager').length).toBeGreaterThan(0)
    expect(screen.getByText(/57 in total/i)).toBeInTheDocument()
    const request = api.callsTo('GET', '/users').at(-1).query
    expect(request).toMatchObject({ page: '2', limit: '10', search: 'zed', isActive: 'true' })
  })
})

describe('the tree used for the unit names is the manager\'s own', () => {
  test('a unit outside the manager\'s tree is "Inactive or unavailable unit", never guessed, and only a null is "No unit"', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => [makeNode('unit-hq', 'Head Office', [makeNode('unit-sales', 'Sales')])])
    api.get('/users', () => pageOf([employee, makeUser({ ...inactiveEmployee, isActive: true })]))
    renderApp({ route: '/users', session: MANAGER, api })
    expect(within(await rowOf('Eve Employee')).getByText('Head Office / Sales')).toBeInTheDocument()
    expect(within(await rowOf('Ivan Idle')).getByText('Inactive or unavailable unit')).toBeInTheDocument()
  })
})

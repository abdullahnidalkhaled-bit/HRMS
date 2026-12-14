import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { createFakeApi, fail, makeOrganization, makeUser, pageOf, reply } from '../fakeApi'
import { operationalCalls, renderApp } from '../render'
import { stubShell, tree } from '../stubs'

const ADMIN = { role: 'ADMIN', orgUnitId: null }
const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null }

const choose = async (user, scope, comboName, optionName) => {
  await user.click(within(scope).getByRole('combobox', { name: comboName }))
  await user.click(await screen.findByRole('option', { name: optionName }))
}
const optionsOf = async (user, scope, comboName) => {
  await user.click(within(scope).getByRole('combobox', { name: comboName }))
  const names = (await screen.findAllByRole('option')).map((o) => o.textContent.trim())
  await user.keyboard('{Escape}')
  return names
}

/** The backend of the people pages for an ADMIN: the tree, the list, and what they register on top. */
function peopleApi(users = []) {
  const api = stubShell(createFakeApi())
  api.get('/org-units/tree', () => tree())
  api.get('/users', () => pageOf(users))
  return api
}

const employee = makeUser({ id: 'emp-1', name: 'Eve Employee', email: 'eve@example.com', role: 'EMPLOYEE', orgUnitId: 'unit-sales' })
const manager = makeUser({ id: 'mgr-1', name: 'Mona Manager', email: 'mona@example.com', role: 'MANAGER', orgUnitId: 'unit-sales' })
const otherAdmin = makeUser({ id: 'adm-2', name: 'Other Admin', email: 'other@example.com', role: 'ADMIN', orgUnitId: null })

describe('creating an account', () => {
  test('an ADMIN is offered MANAGER and EMPLOYEE only, never Administrator or Super administrator', async () => {
    const api = peopleApi()
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /add user/i }))[0])
    const dialog = await screen.findByRole('dialog')
    expect(await optionsOf(user, dialog, /^role/i)).toEqual(['Manager', 'Employee'])
  })

  test('a MANAGER or EMPLOYEE needs a unit: without one nothing is sent', async () => {
    const api = peopleApi()
    api.post('/users', () => reply(201, makeUser()))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /add user/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/full name/i), 'New Person')
    await user.type(within(dialog).getByLabelText(/email address/i), 'new@example.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await user.click(within(dialog).getByRole('button', { name: /create user/i }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/choose a unit/i) // the field's error (the placeholder says the same)
    expect(api.callsTo('POST', '/users')).toHaveLength(0)
  })

  test('creating an employee sends their first unit and never an organizationId', async () => {
    const api = peopleApi()
    api.post('/users', ({ body }) => reply(201, makeUser({ ...body, id: 'new-1', mustChangePassword: false })))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /add user/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/full name/i), 'New Person')
    await user.type(within(dialog).getByLabelText(/email address/i), 'New@Example.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await choose(user, dialog, /organizational unit/i, /Head Office \/ Sales/)
    await user.click(within(dialog).getByRole('button', { name: /create user/i }))

    await waitFor(() => expect(api.callsTo('POST', '/users')).toHaveLength(1))
    expect(api.callsTo('POST', '/users')[0].body).toEqual({ name: 'New Person', email: 'new@example.com', password: 'Passw0rd1', role: 'EMPLOYEE', orgUnitId: 'unit-sales' })
  })

  test('an e-mail that is already taken is shown on the e-mail field', async () => {
    const api = peopleApi()
    api.post('/users', () => fail(409, 'CONFLICT', 'A record with the same unique value already exists'))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /add user/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/full name/i), 'New Person')
    await user.type(within(dialog).getByLabelText(/email address/i), 'taken@example.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await choose(user, dialog, /organizational unit/i, /Head Office \/ Sales/)
    await user.click(within(dialog).getByRole('button', { name: /create user/i }))
    expect(await within(dialog).findByText(/already (registered|used|taken|in use)|is taken|already exists/i)).toBeInTheDocument()
    expect(within(dialog).getByLabelText(/full name/i)).toHaveValue('New Person') // the form survives
  })

  test('a SUPER_ADMIN creates an ADMIN and nothing else: no role to choose, the Organization is chosen, there is NO unit and no unit is even asked for', async () => {
    const api = peopleApi()
    api.get('/organizations', () => pageOf([makeOrganization({ id: 'org-acme', name: 'Acme' })]))
    api.post('/users', ({ body }) => reply(201, makeUser({ ...body, id: 'new-admin', role: 'ADMIN', mustChangePassword: true })))
    renderApp({ route: '/users', session: SUPER, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /add administrator/i }))[0])
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: /add an administrator/i })).toBeInTheDocument()
    expect(within(dialog).queryByRole('combobox', { name: /^role/i })).not.toBeInTheDocument() // nothing to choose between
    expect(within(dialog).getByText('Administrator')).toBeInTheDocument()
    expect(within(dialog).queryByRole('combobox', { name: /organizational unit/i })).not.toBeInTheDocument()
    await user.type(within(dialog).getByLabelText(/full name/i), 'New Admin')
    await user.type(within(dialog).getByLabelText(/email address/i), 'admin2@example.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await choose(user, dialog, /^organization(?!al)/i, 'Acme')
    await user.click(within(dialog).getByRole('button', { name: /create administrator/i }))

    await waitFor(() => expect(api.callsTo('POST', '/users')).toHaveLength(1))
    const body = api.callsTo('POST', '/users')[0].body
    expect(body).toEqual({ name: 'New Admin', email: 'admin2@example.com', password: 'Passw0rd1', role: 'ADMIN', organizationId: 'org-acme' })
    expect(body).not.toHaveProperty('orgUnitId')
    expect(await screen.findByText(/must change the password you set/i)).toBeInTheDocument()
    expect(operationalCalls(api)).toEqual([]) // the platform identity never reads a unit tree
  })
})

describe('editing and deactivating accounts', () => {
  test('an ADMIN may act on MANAGER and EMPLOYEE accounts but is offered nothing to do to another administrator', async () => {
    const api = peopleApi([employee, otherAdmin])
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for eve employee/i }))[0])
    expect(await screen.findByRole('menuitem', { name: /^edit$/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /reset password/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /deactivate/i })).toBeInTheDocument()
    await user.keyboard('{Escape}')

    await user.click((await screen.findAllByRole('button', { name: /actions for other admin/i }))[0])
    expect(await screen.findByRole('menuitem', { name: /view details/i })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /^edit$|reset password|deactivate/i })).not.toBeInTheDocument()
  })

  test('a SUPER_ADMIN may act on an administrator\'s account', async () => {
    const api = peopleApi([otherAdmin])
    renderApp({ route: '/users', session: SUPER, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for other admin/i }))[0])
    expect(await screen.findByRole('menuitem', { name: /^edit$/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /deactivate/i })).toBeInTheDocument()
  })

  test('changing an employee to MANAGER sends the role and NOTHING about the unit or the status', async () => {
    const api = peopleApi([employee])
    api.patch('/users/:id', ({ body }) => makeUser({ ...employee, ...body }))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for eve employee/i }))[0])
    await user.click(await screen.findByRole('menuitem', { name: /^edit$/i }))
    const dialog = await screen.findByRole('dialog')
    await choose(user, dialog, /^role/i, 'Manager')
    await user.click(within(dialog).getByRole('button', { name: /save changes/i }))

    await waitFor(() => expect(api.callsTo('PATCH', '/users/emp-1')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-1')[0].body).toEqual({ role: 'MANAGER' })
  })

  test('the unit is shown in the edit form but cannot be edited there: it points to Transfer (an employee) or Assign to a unit (a manager)', async () => {
    const api = peopleApi([employee, manager])
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for eve employee/i }))[0])
    await user.click(await screen.findByRole('menuitem', { name: /^edit$/i }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('combobox', { name: /organizational unit/i })).not.toBeInTheDocument()
    expect(within(dialog).getByText(/Head Office \/ Sales/)).toBeInTheDocument()
    expect(within(dialog).getByText(/“Transfer”/)).toBeInTheDocument()
  })

  test('an edit that changes nothing sends no request', async () => {
    const api = peopleApi([employee])
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for eve employee/i }))[0])
    await user.click(await screen.findByRole('menuitem', { name: /^edit$/i }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /save changes/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.callsTo('PATCH', '/users/emp-1')).toHaveLength(0)
  })

  test('deactivating asks first, calls DELETE (which answers 200 with the user, not 204) and reports the last-administrator rule when it applies', async () => {
    const api = peopleApi([employee])
    api.delete('/users/:id', () => fail(409, 'LAST_ADMIN', 'At least one active administrator must remain'))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for eve employee/i }))[0])
    await user.click(await screen.findByRole('menuitem', { name: /deactivate/i }))
    const dialog = await screen.findByRole('alertdialog')
    expect(api.callsTo('DELETE', '/users/emp-1')).toHaveLength(0)
    await user.click(within(dialog).getByRole('button', { name: /^deactivate$/i }))
    expect(await screen.findByText(/at least one active administrator must remain/i)).toBeInTheDocument()
  })

  test('re-activating an account whose UNIT is still active sends just isActive', async () => {
    const inactive = makeUser({ ...employee, id: 'emp-9', name: 'Back Again', isActive: false, orgUnitId: 'unit-sales' })
    const api = peopleApi([inactive])
    api.patch('/users/:id', ({ body }) => makeUser({ ...inactive, ...body }))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for back again/i }))[0])
    await user.click(await screen.findByRole('menuitem', { name: /^activate$/i }))
    const dialog = await screen.findByRole('alertdialog')
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^activate$/i })).toBeEnabled())
    await user.click(within(dialog).getByRole('button', { name: /^activate$/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/users/emp-9')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-9')[0].body).toEqual({ isActive: true })
  })

  test('re-activating an account whose unit was DEACTIVATED asks for an active unit and sends it in the same request', async () => {
    const inactive = makeUser({ ...employee, id: 'emp-9', name: 'Lost Unit', isActive: false, orgUnitId: 'unit-gone' })
    const api = peopleApi([inactive])
    api.patch('/users/:id', ({ body }) => makeUser({ ...inactive, ...body }))
    renderApp({ route: '/users', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for lost unit/i }))[0])
    await user.click(await screen.findByRole('menuitem', { name: /^activate$/i }))
    const dialog = await screen.findByRole('alertdialog')
    expect(await within(dialog).findByText(/unit was deactivated/i)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /^activate$/i })).toBeDisabled() // not until a unit is chosen
    await choose(user, dialog, /organizational unit/i, /Head Office \/ Operations/)
    await user.click(within(dialog).getByRole('button', { name: /^activate$/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/users/emp-9')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/users/emp-9')[0].body).toEqual({ isActive: true, orgUnitId: 'unit-ops' })
  })
})

describe('what a MANAGER and an EMPLOYEE are not offered', () => {
  test('a MANAGER sees the people of their tree but no way to add, edit or reset anybody; the only action is to activate / deactivate an EMPLOYEE (see manager-experience.test.jsx)', async () => {
    const api = peopleApi([employee])
    renderApp({ route: '/users', session: { role: 'MANAGER', orgUnitId: 'unit-hq' }, api })
    expect((await screen.findAllByText('Eve Employee')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /add user/i })).not.toBeInTheDocument()
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /actions for eve employee/i }))[0])
    expect(await screen.findByRole('menuitem', { name: /view details/i })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /^edit$|reset password/i })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /^deactivate$/i })).toBeInTheDocument() // for an EMPLOYEE of their tree, and nothing more
  })

  test('on an employee\'s page a MANAGER has no Transfer, no Edit and no history of unit changes (only activate / deactivate)', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => employee)
    renderApp({ route: '/users/emp-1', session: { role: 'MANAGER', orgUnitId: 'unit-hq' }, api })
    expect(await screen.findByRole('heading', { level: 1, name: 'Eve Employee' })).toBeInTheDocument()
    for (const name of [/^transfer$/i, /^edit$/i, /assign to a unit/i, /reset password/i]) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^deactivate$/i })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /transfer history/i })).not.toBeInTheDocument()
    expect(api.calls.some((c) => c.path.endsWith('/transfers'))).toBe(false)
  })
})

describe('transferring an employee', () => {
  const detailsApi = (overrides = {}) => {
    const api = peopleApi()
    api.get('/users/:id', ({ params }) => (params.id === 'emp-1' ? { ...employee, ...overrides } : makeUser({ id: params.id, name: 'Someone' })))
    api.get('/users/:id/transfers', () => pageOf([]))
    return api
  }

  test('the dedicated endpoint is used, the current unit is not offered, and an empty reason is left out of the body', async () => {
    const api = detailsApi()
    api.post('/users/:id/transfer', ({ params, body }) => ({ changed: true, userId: params.id, orgUnitId: body.orgUnitId, transfer: { id: 't1' } }))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^transfer$/i }))
    const dialog = await screen.findByRole('dialog')
    const options = await optionsOf(user, dialog, /new unit/i)
    expect(options).not.toContain('Head Office / Sales') // they are already there
    expect(options).toEqual(expect.arrayContaining(['Head Office', 'Head Office / Operations', 'Lab']))
    await choose(user, dialog, /new unit/i, /Head Office \/ Operations/)
    await user.click(within(dialog).getByRole('button', { name: /^transfer$/i }))

    await waitFor(() => expect(api.callsTo('POST', '/users/emp-1/transfer')).toHaveLength(1))
    expect(api.callsTo('POST', '/users/emp-1/transfer')[0].body).toEqual({ orgUnitId: 'unit-ops' }) // no `reason: ""`
    expect(api.callsTo('PATCH', '/users/emp-1')).toHaveLength(0) // never a generic unit update
    expect(await screen.findByText(/Eve Employee was transferred/i)).toBeInTheDocument()
  })

  test('a reason is sent when given, and refused locally when shorter than the backend allows', async () => {
    const api = detailsApi()
    api.post('/users/:id/transfer', ({ params, body }) => ({ changed: true, userId: params.id, orgUnitId: body.orgUnitId, transfer: { id: 't1' } }))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^transfer$/i }))
    const dialog = await screen.findByRole('dialog')
    await choose(user, dialog, /new unit/i, /Lab/)
    await user.type(within(dialog).getByLabelText(/reason/i), 'ab')
    await user.click(within(dialog).getByRole('button', { name: /^transfer$/i }))
    expect(await within(dialog).findByText(/at least 3|3 characters/i)).toBeInTheDocument()
    expect(api.callsTo('POST', '/users/emp-1/transfer')).toHaveLength(0)

    await user.type(within(dialog).getByLabelText(/reason/i), 'c')
    await user.click(within(dialog).getByRole('button', { name: /^transfer$/i }))
    await waitFor(() => expect(api.callsTo('POST', '/users/emp-1/transfer')).toHaveLength(1))
    expect(api.callsTo('POST', '/users/emp-1/transfer')[0].body).toEqual({ orgUnitId: 'unit-lab', reason: 'abc' })
  })

  test('changed:false is reported as "nothing changed", not as a transfer', async () => {
    const api = detailsApi()
    api.post('/users/:id/transfer', ({ params, body }) => ({ changed: false, userId: params.id, orgUnitId: body.orgUnitId, transfer: null }))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^transfer$/i }))
    const dialog = await screen.findByRole('dialog')
    await choose(user, dialog, /new unit/i, /Lab/)
    await user.click(within(dialog).getByRole('button', { name: /^transfer$/i }))
    expect(await screen.findByText(/already in that unit: nothing changed/i)).toBeInTheDocument()
    expect(screen.queryByText(/was transferred/i)).not.toBeInTheDocument()
  })

  test.each([
    ['NOT_AN_EMPLOYEE', 400, /only an employee can be transferred/i],
    ['EMPLOYEE_INACTIVE', 409, /inactive employee cannot be transferred/i],
  ])('the backend\'s %s refusal is explained in the dialog, which stays open', async (code, status, text) => {
    const api = detailsApi()
    api.post('/users/:id/transfer', () => fail(status, code, 'refused'))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^transfer$/i }))
    const dialog = await screen.findByRole('dialog')
    await choose(user, dialog, /new unit/i, /Lab/)
    await user.click(within(dialog).getByRole('button', { name: /^transfer$/i }))
    expect(await within(dialog).findByText(text)).toBeInTheDocument()
  })

  test('a destination the backend refuses is shown on the unit field', async () => {
    const api = detailsApi()
    api.post('/users/:id/transfer', () => fail(400, 'INVALID_ORG_UNIT', 'Organizational unit does not exist'))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^transfer$/i }))
    const dialog = await screen.findByRole('dialog')
    await choose(user, dialog, /new unit/i, /Lab/)
    await user.click(within(dialog).getByRole('button', { name: /^transfer$/i }))
    expect(await within(dialog).findByText(/no longer exists|does not exist/i)).toBeInTheDocument()
  })

  test('a double click on Transfer sends ONE request', async () => {
    const api = detailsApi()
    let release
    api.post('/users/:id/transfer', ({ params, body }) => new Promise((resolve) => (release = () => resolve({ changed: true, userId: params.id, orgUnitId: body.orgUnitId, transfer: { id: 't1' } }))))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^transfer$/i }))
    const dialog = await screen.findByRole('dialog')
    await choose(user, dialog, /new unit/i, /Lab/)
    const confirm = within(dialog).getByRole('button', { name: /^transfer$/i })
    await user.dblClick(confirm)
    await waitFor(() => expect(api.callsTo('POST', '/users/emp-1/transfer').length).toBeGreaterThan(0))
    expect(api.callsTo('POST', '/users/emp-1/transfer')).toHaveLength(1)
    release()
  })

  test('an INACTIVE employee has no Transfer button, and the page says why', async () => {
    const api = detailsApi({ isActive: false })
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    expect(await screen.findByRole('heading', { level: 1, name: 'Eve Employee' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^transfer$/i })).not.toBeInTheDocument()
    expect(screen.getByText(/inactive employee cannot be transferred/i)).toBeInTheDocument()
  })

  test('a MANAGER\'s page offers "Assign to a unit" (the assignment endpoint), not Transfer', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => manager)
    api.get('/managers/:id/assignments', () => pageOf([]))
    api.put('/managers/:id/assignment', ({ params, body }) => ({ changed: true, managerId: params.id, orgUnitId: body.orgUnitId, assignment: { id: 'a1' } }))
    renderApp({ route: '/users/mgr-1', session: ADMIN, api })
    const user = userEvent.setup()
    expect(screen.queryByRole('button', { name: /^transfer$/i })).not.toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: /assign to a unit/i }))
    const dialog = await screen.findByRole('dialog')
    await choose(user, dialog, /^unit/i, /Lab/)
    await user.click(within(dialog).getByRole('button', { name: /^assign$/i }))
    await waitFor(() => expect(api.callsTo('PUT', '/managers/mgr-1/assignment')).toHaveLength(1))
    expect(api.callsTo('PUT', '/managers/mgr-1/assignment')[0].body).toEqual({ orgUnitId: 'unit-lab' })
    expect(api.callsTo('POST', '/users/mgr-1/transfer')).toHaveLength(0)
  })
})

describe('the histories', () => {
  const row = (extra) => ({ id: 'row-1', userId: 'emp-1', fromUnitId: 'unit-sales', toUnitId: 'unit-ops', effectiveAt: '2026-11-02T09:15:00.000Z', actorId: 'adm-1', reason: 'Team restructure', createdAt: '2026-11-02T09:15:00.000Z', fromUnit: { id: 'unit-sales', name: 'Sales' }, toUnit: { id: 'unit-ops', name: 'Operations' }, ...extra })

  test('the transfer history shows when, from where to where, by whom and why - newest first, as the backend sent it', async () => {
    const api = peopleApi()
    api.get('/users/:id', ({ params }) => (params.id === 'emp-1' ? employee : makeUser({ id: params.id, name: 'Aisha Admin', role: 'ADMIN' })))
    api.get('/users/:id/transfers', () => pageOf([row({ id: 'r2', fromUnitId: 'unit-ops', toUnitId: 'unit-lab', fromUnit: { id: 'unit-ops', name: 'Operations' }, toUnit: { id: 'unit-lab', name: 'Lab' }, effectiveAt: '2026-12-01T10:00:00.000Z', reason: null }), row()]))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })

    expect(await screen.findByRole('heading', { name: /transfer history/i })).toBeInTheDocument()
    const rows = (await screen.findAllByText('Team restructure')).map((el) => el.closest('tr'))
    expect(within(rows[0]).getByText('Sales')).toBeInTheDocument()
    expect(within(rows[0]).getByText('Operations')).toBeInTheDocument()
    expect(await within(rows[0]).findByText('Aisha Admin')).toBeInTheDocument() // the actor is looked up by id
    const all = screen.getAllByRole('row').map((r) => r.textContent)
    expect(all.findIndex((text) => /Lab/.test(text))).toBeLessThan(all.findIndex((text) => /Team restructure/.test(text))) // newest first
  })

  test('a first placement has no source unit: it says "First placement", it does not invent one', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => employee)
    api.get('/users/:id/transfers', () => pageOf([row({ fromUnitId: null, fromUnit: null, actorId: null, reason: null })]))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const first = (await screen.findAllByText('First placement'))[0].closest('tr')
    expect(within(first).getByText('Operations')).toBeInTheDocument()
    expect(within(first).getByText('Not recorded')).toBeInTheDocument() // no actor on the row: not guessed either
  })

  test('an actor the viewer cannot read is "Not available", never a guessed name', async () => {
    const api = peopleApi()
    api.get('/users/:id', ({ params }) => (params.id === 'emp-1' ? employee : fail(404, 'NOT_FOUND', 'User not found')))
    api.get('/users/:id/transfers', () => pageOf([row({ actorId: 'someone-else' })]))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    const first = (await screen.findAllByText('Team restructure'))[0].closest('tr')
    expect(await within(first).findByText('Not available')).toBeInTheDocument()
  })

  test('an EMPLOYEE reading their own history does not ask for the administrator who made the change (a request the backend always refuses): it says "Not available"', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => [{ id: 'unit-sales', name: 'Sales', parentId: null, children: [] }])
    api.get('/users/:id', ({ params }) => (params.id === 'user-me' ? makeUser({ id: 'user-me', name: 'Eve Employee', role: 'EMPLOYEE', orgUnitId: 'unit-sales' }) : fail(403, 'FORBIDDEN', 'You do not have permission')))
    api.get('/users/:id/transfers', () => pageOf([row({ userId: 'user-me', actorId: 'adm-1' })]))
    renderApp({ route: '/users/user-me', session: { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }, api })

    const first = (await screen.findAllByText('Team restructure'))[0].closest('tr')
    expect(await within(first).findByText('Not available')).toBeInTheDocument()
    expect(api.callsTo('GET', '/users/adm-1')).toHaveLength(0) // nobody was asked about the actor
    expect(api.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/users/') && !c.path.endsWith('/transfers') && c.path !== '/users/user-me')).toEqual([])
  })

  test('an employee with no recorded transfers sees an honest empty state', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => employee)
    api.get('/users/:id/transfers', () => pageOf([]))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    expect(await screen.findByText(/no transfers recorded/i)).toBeInTheDocument()
    expect(screen.getByText(/have no earlier record/i)).toBeInTheDocument()
  })

  test('an EMPLOYEE reads their OWN history through the same endpoint, and has no controls', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => ({ ...employee, id: 'user-me' }))
    api.get('/users/:id/transfers', ({ params }) => {
      expect(params.id).toBe('user-me')
      return pageOf([row({ userId: 'user-me', actorId: 'user-me' })])
    })
    renderApp({ route: '/users/user-me', session: { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }, api })
    expect(await screen.findByRole('heading', { name: /transfer history/i })).toBeInTheDocument()
    expect((await screen.findAllByText('Team restructure')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /^transfer$|^edit$|deactivate/i })).not.toBeInTheDocument()
  })

  test('the manager assignment history is read from its own endpoint and shows the first assignment honestly', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => manager)
    api.get('/managers/:id/assignments', () =>
      pageOf([
        { id: 'a2', managerId: 'mgr-1', previousUnitId: 'unit-ops', newUnitId: 'unit-sales', effectiveAt: '2026-12-01T08:00:00.000Z', actorId: null, reason: null, createdAt: '2026-12-01T08:00:00.000Z', previousUnit: { id: 'unit-ops', name: 'Operations' }, newUnit: { id: 'unit-sales', name: 'Sales' } },
        { id: 'a1', managerId: 'mgr-1', previousUnitId: null, newUnitId: 'unit-ops', effectiveAt: '2026-06-01T08:00:00.000Z', actorId: null, reason: 'Initial', createdAt: '2026-06-01T08:00:00.000Z', previousUnit: null, newUnit: { id: 'unit-ops', name: 'Operations' } },
      ]),
    )
    renderApp({ route: '/users/mgr-1', session: ADMIN, api })
    expect(await screen.findByRole('heading', { name: /assignment history/i })).toBeInTheDocument()
    expect((await screen.findAllByText('First assignment')).length).toBeGreaterThan(0)
    expect(api.callsTo('GET', '/managers/mgr-1/assignments')).not.toHaveLength(0)
    expect(api.calls.some((c) => c.path.endsWith('/transfers'))).toBe(false) // a manager's history is not an employee's
  })

  test('a history the backend refuses (403) is an access-denied state, not a table of leftovers', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => employee)
    api.get('/users/:id/transfers', () => fail(403, 'FORBIDDEN', 'You are not allowed to view this transfer history'))
    renderApp({ route: '/users/emp-1', session: ADMIN, api })
    expect((await screen.findAllByText(/access denied/i)).length).toBeGreaterThan(0)
  })
})

describe('a user the viewer cannot reach', () => {
  test('another Organization\'s account is a not-found state (the backend answers 404, the same as an unknown id) and nothing of it is shown', async () => {
    const api = peopleApi()
    api.get('/users/:id', () => fail(404, 'NOT_FOUND', 'User not found'))
    renderApp({ route: '/users/foreign-1', session: ADMIN, api })
    expect(await screen.findByText(/not found/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^transfer$|^edit$|deactivate/i })).not.toBeInTheDocument()
  })
})

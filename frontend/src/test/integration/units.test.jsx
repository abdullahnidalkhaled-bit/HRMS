import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { createFakeApi, fail, makeUser, pageOf, reply } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell, tree, unitDetail } from '../stubs'

const ADMIN = { role: 'ADMIN', orgUnitId: null }
const salesDetail = (extra) => unitDetail('unit-sales', 'Sales', { parent: { id: 'unit-hq', name: 'Head Office' }, ...extra })

/** The backend of the structure page: the tree, one unit's detail, its accounts and its managers. */
function structureApi({ detail = { children: 0, users: 0 }, activeMembers = 0, members = [], managers = [] } = {}) {
  const api = stubShell(createFakeApi())
  api.get('/org-units/tree', () => tree())
  api.get('/org-units/:id', ({ params }) => (params.id === 'unit-sales' ? salesDetail(detail) : unitDetail(params.id, params.id === 'unit-hq' ? 'Head Office' : 'Other', { children: 2 })))
  api.get('/org-units/:id/managers', () => pageOf(managers))
  api.get('/users', ({ query }) => {
    if (query.isActive === 'true' && query.limit === '1') return pageOf([], { total: activeMembers, limit: 1 }) // the count of ACTIVE accounts
    return pageOf(members, { total: members.length })
  })
  return api
}

const openUnit = async (user, name) => {
  const unitTree = await screen.findByRole('tree')
  await user.click(within(unitTree).getByRole('button', { name }))
}

describe('the unit structure', () => {
  test('the tree is shown as a hierarchy of the units the backend returned, and a unit opens its details', async () => {
    const api = structureApi({ detail: { children: 0, users: 4 }, activeMembers: 2 })
    renderApp({ route: '/organization', session: ADMIN, api })

    const user = userEvent.setup()
    const unitTree = await screen.findByRole('tree')
    // a node's button also carries its number of sub-units ("Head Office 2")
    for (const name of [/^Head Office/, /^Sales/, /^Operations/, /^Lab/]) expect(within(unitTree).getByRole('button', { name })).toBeInTheDocument()
    await openUnit(user, 'Sales')
    expect(await screen.findByRole('heading', { level: 2, name: 'Sales' })).toBeInTheDocument()
    expect(await screen.findByText(/part of/i)).toBeInTheDocument()
  })

  test('there is no way to DELETE a unit: the action is "Deactivate", and the page says deactivated units leave the structure', async () => {
    const api = structureApi()
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    expect(await screen.findByRole('button', { name: /^deactivate$/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete|remove/i })).not.toBeInTheDocument()
    expect(screen.getByText(/only active units are shown/i)).toBeInTheDocument()
  })

  test('ACTIVE members block a deactivation, and the button says exactly what is in the way', async () => {
    const api = structureApi({ detail: { children: 1, users: 3 }, activeMembers: 2 })
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')

    const button = await screen.findByRole('button', { name: /^deactivate$/i })
    await waitFor(() => expect(button).toBeDisabled())
    expect(screen.getByText(/1 active sub-unit/i)).toBeInTheDocument()
    expect(screen.getByText(/2 active member/i)).toBeInTheDocument()
  })

  test('INACTIVE former employees do NOT block it: 3 accounts are assigned, none is active, and the deactivation goes ahead', async () => {
    // `_count.users` is 3 (it counts inactive accounts too), but the backend only refuses ACTIVE accounts
    const api = structureApi({ detail: { children: 0, users: 3 }, activeMembers: 0, members: [makeUser({ id: 'f1', name: 'Former One', isActive: false, orgUnitId: 'unit-sales' })] })
    api.delete('/org-units/:id', () => reply(204))
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')

    const button = await screen.findByRole('button', { name: /^deactivate$/i })
    await waitFor(() => expect(button).toBeEnabled())
    await user.click(button)
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/nothing is deleted/i)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: /^deactivate$/i }))

    await waitFor(() => expect(api.callsTo('DELETE', '/org-units/unit-sales')).toHaveLength(1))
    expect(await screen.findByText(/“Sales” was deactivated/i)).toBeInTheDocument()
  })

  test('former employees are listed as such (inactive) among the unit\'s accounts', async () => {
    const api = structureApi({ detail: { children: 0, users: 2 }, activeMembers: 1, members: [makeUser({ id: 'a1', name: 'Active Ann', isActive: true }), makeUser({ id: 'f1', name: 'Former Fred', isActive: false })] })
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    const list = await screen.findByText('Former Fred')
    expect(within(list.closest('li')).getByText('Inactive')).toBeInTheDocument()
    expect(within(screen.getByText('Active Ann').closest('li')).queryByText('Inactive')).not.toBeInTheDocument()
  })

  test('when the backend still refuses (someone joined meanwhile) its UNIT_NOT_EMPTY counts are shown and the unit stays', async () => {
    const api = structureApi({ detail: { children: 0, users: 0 }, activeMembers: 0 })
    api.delete('/org-units/:id', () => fail(409, 'UNIT_NOT_EMPTY', 'Unit still has child units or users', { children: 0, users: 1 }))
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    await user.click(await screen.findByRole('button', { name: /^deactivate$/i }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^deactivate$/i }))

    expect(await screen.findByText(/1 active user/i)).toBeInTheDocument()
    expect(within(screen.getByRole('tree')).getByRole('button', { name: 'Sales' })).toBeInTheDocument()
  })

  test('the last unit of an Organization cannot be deactivated: the backend\'s LAST_ORG_UNIT is explained', async () => {
    const api = structureApi()
    api.delete('/org-units/:id', () => fail(409, 'LAST_ORG_UNIT', 'An organization must keep at least one organizational unit'))
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    await user.click(await screen.findByRole('button', { name: /^deactivate$/i }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^deactivate$/i }))
    expect(await screen.findByText(/at least one active unit/i)).toBeInTheDocument()
  })

  test('renaming sends only what changed', async () => {
    const api = structureApi()
    api.patch('/org-units/:id', ({ body }) => ({ id: 'unit-sales', name: body.name ?? 'Sales', parentId: 'unit-hq', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' }))
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    await user.click(await screen.findByRole('button', { name: /^edit$/i }))
    const dialog = await screen.findByRole('dialog')
    const name = within(dialog).getByLabelText(/unit name/i)
    await user.clear(name)
    await user.type(name, 'Revenue')
    await user.click(within(dialog).getByRole('button', { name: /save changes/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/org-units/unit-sales')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/org-units/unit-sales')[0].body).toEqual({ name: 'Revenue' })
  })

  test('a duplicate sibling name is reported on the name field', async () => {
    const api = structureApi()
    api.post('/org-units', () => fail(409, 'DUPLICATE_NAME', 'A sibling unit with this name already exists'))
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /new unit/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/unit name/i), 'Sales')
    await user.click(within(dialog).getByRole('button', { name: /create/i }))
    expect(await within(dialog).findByText(/already|taken|exists/i)).toBeInTheDocument()
    expect(api.callsTo('POST', '/org-units')[0].body).toEqual({ name: 'Sales', parentId: null }) // an ADMIN never sends organizationId
  })
})

describe('managers of a unit', () => {
  test('the managers are listed from the dedicated endpoint, with inactive ones marked', async () => {
    const api = structureApi({
      managers: [
        { id: 'm1', name: 'Mona Manager', email: 'mona@example.com', isActive: true },
        { id: 'm2', name: 'Old Manager', email: 'old@example.com', isActive: false },
      ],
    })
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    const mona = await screen.findByText('Mona Manager')
    expect(within(mona.closest('li')).queryByText('Inactive')).not.toBeInTheDocument()
    expect(within(screen.getByText('Old Manager').closest('li')).getByText('Inactive')).toBeInTheDocument()
    expect(api.callsTo('GET', '/org-units/unit-sales/managers')).not.toHaveLength(0)
  })

  test('an ADMIN can assign a manager (not through a generic user update); the dialog is the dedicated one', async () => {
    const api = structureApi()
    api.get('/users', ({ query }) => (query.role === 'MANAGER' ? pageOf([makeUser({ id: 'm9', name: 'Pick Me', email: 'pick@example.com', role: 'MANAGER', orgUnitId: 'unit-ops' })]) : pageOf([])))
    api.put('/managers/:id/assignment', ({ params, body }) => ({ changed: true, managerId: params.id, orgUnitId: body.orgUnitId, assignment: { id: 'asg-1' } }))
    renderApp({ route: '/organization', session: ADMIN, api })

    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    await user.click(await screen.findByRole('button', { name: /assign a manager/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('combobox'))
    await user.click(await screen.findByText('Pick Me'))
    await user.type(within(dialog).getByLabelText(/reason/i), 'Takes over Sales')
    await user.click(within(dialog).getByRole('button', { name: /^assign$/i }))

    await waitFor(() => expect(api.callsTo('PUT', '/managers/m9/assignment')).toHaveLength(1))
    expect(api.callsTo('PUT', '/managers/m9/assignment')[0].body).toEqual({ orgUnitId: 'unit-sales', reason: 'Takes over Sales' })
    expect(api.callsTo('PATCH', '/users/m9')).toHaveLength(0) // never the generic user update
    // the picker only offers active managers
    expect(api.callsTo('GET', '/users').some((c) => c.query.role === 'MANAGER' && c.query.isActive === 'true')).toBe(true)
  })

  test('assigning a manager who is already there says nothing changed, and an empty reason is not sent at all', async () => {
    const api = structureApi()
    api.get('/users', ({ query }) => (query.role === 'MANAGER' ? pageOf([makeUser({ id: 'm9', name: 'Pick Me', role: 'MANAGER', orgUnitId: 'unit-sales' })]) : pageOf([])))
    api.put('/managers/:id/assignment', ({ params, body }) => ({ changed: false, managerId: params.id, orgUnitId: body.orgUnitId, assignment: null }))
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    await user.click(await screen.findByRole('button', { name: /assign a manager/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('combobox'))
    await user.click(await screen.findByText('Pick Me'))
    await user.click(within(dialog).getByRole('button', { name: /^assign$/i }))

    expect(await screen.findByText(/already leads Sales: nothing changed/i)).toBeInTheDocument()
    expect(api.callsTo('PUT', '/managers/m9/assignment')[0].body).toEqual({ orgUnitId: 'unit-sales' }) // no `reason: ""` (the backend would answer 400)
  })

  test('a MANAGER sees the managers of their units but has no structure controls and no assignment button', async () => {
    const api = structureApi({ managers: [{ id: 'm1', name: 'Mona Manager', email: 'mona@example.com', isActive: true }] })
    renderApp({ route: '/organization', session: { role: 'MANAGER', orgUnitId: 'unit-hq' }, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')
    expect(await screen.findByText('Mona Manager')).toBeInTheDocument()
    for (const name of [/assign a manager/i, /^deactivate$/i, /^edit$/i, /new unit/i, /add sub-?unit/i]) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })

  test('an EMPLOYEE sees their own unit only, with no member list, no managers list and no controls', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => [{ id: 'unit-sales', name: 'Sales', parentId: 'unit-hq', children: [] }])
    api.get('/org-units/:id', () => salesDetail({ children: 0, users: 7 }))
    renderApp({ route: '/organization', session: { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }, api })
    expect(await screen.findByRole('heading', { level: 2, name: 'Sales' })).toBeInTheDocument()
    expect(screen.getByText(/member list is available to managers and administrators/i)).toBeInTheDocument()
    expect(api.callsTo('GET', '/users')).toHaveLength(0)
    expect(api.calls.some((c) => c.path.endsWith('/managers'))).toBe(false)
    expect(screen.queryByRole('button', { name: /deactivate|edit|new unit/i })).not.toBeInTheDocument()
  })
})

describe('the parent of a unit', () => {
  test('an EMPLOYEE\'s parent lies outside their tree: it is named, but it is not offered as a link that goes nowhere', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => [{ id: 'unit-sales', name: 'Sales', parentId: 'unit-hq', children: [] }])
    api.get('/org-units/:id', () => salesDetail({ children: 0, users: 7 }))
    renderApp({ route: '/organization', session: { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }, api })

    const line = (await screen.findByText(/^part of/i)).closest('p')
    expect(within(line).getByText('Head Office')).toBeInTheDocument()
    expect(within(line).queryByRole('button', { name: 'Head Office' })).not.toBeInTheDocument()
  })

  test('for an ADMIN, whose tree contains the parent, it is a link that opens it (the control of the test above)', async () => {
    const api = structureApi()
    renderApp({ route: '/organization', session: ADMIN, api })
    const user = userEvent.setup()
    await openUnit(user, 'Sales')

    const line = (await screen.findByText(/^part of/i)).closest('p')
    await user.click(within(line).getByRole('button', { name: 'Head Office' }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Head Office' })).toBeInTheDocument()
  })
})

describe('units that are not in the visible structure are never given a made-up name', () => {
  test('an inactive former employee whose unit was deactivated is shown against an "inactive or unavailable unit", not another unit', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => tree())
    api.get('/users', () => pageOf([makeUser({ id: 'f1', name: 'Former Fred', isActive: false, orgUnitId: 'unit-deactivated' }), makeUser({ id: 'a1', name: 'Active Ann', orgUnitId: 'unit-sales' })]))
    renderApp({ route: '/users', session: ADMIN, api })

    const fred = (await screen.findAllByText('Former Fred'))[0]
    expect(within(fred.closest('tr')).getByText(/inactive or unavailable unit/i)).toBeInTheDocument()
    const ann = screen.getAllByText('Active Ann')[0]
    expect(within(ann.closest('tr')).getByText(/Head Office \/ Sales/)).toBeInTheDocument()
  })

  test('an ADMIN account is shown with no unit (that is correct for them), not as a missing one', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => tree())
    api.get('/users', () => pageOf([makeUser({ id: 'ad1', name: 'Other Admin', role: 'ADMIN', orgUnitId: null })]))
    renderApp({ route: '/users', session: { role: 'SUPER_ADMIN', orgUnitId: null }, api })
    const row = (await screen.findAllByText('Other Admin'))[0].closest('tr')
    expect(within(row).queryByText(/no unit/i)).not.toBeInTheDocument()
    expect(within(row).queryByText(/inactive or unavailable unit/i)).not.toBeInTheDocument()
  })
})

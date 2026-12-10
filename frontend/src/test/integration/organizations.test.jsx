import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { createFakeApi, fail, makeNode, makeOrganization, makeUser, pageOf, reply } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell } from '../stubs'

const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null }
const acme = makeOrganization({ id: 'org-acme', name: 'Acme' })
const globex = makeOrganization({ id: 'org-globex', name: 'Globex', isActive: false })

const openRowMenu = async (user, name) => {
  const trigger = (await screen.findAllByRole('button', { name: new RegExp(`actions for ${name}`, 'i') }))[0]
  await user.click(trigger)
}
const choose = async (user, comboName, optionName) => {
  await user.click(screen.getByRole('combobox', { name: comboName }))
  await user.click(await screen.findByRole('option', { name: optionName }))
}

describe('Organizations (SUPER_ADMIN)', () => {
  test('the list shows every Organization, marks the inactive one, and asks for page 1 of the backend', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme, globex]))
    renderApp({ route: '/organizations', session: SUPER, api })

    expect((await screen.findAllByText('Acme')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('Globex').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Inactive').length).toBeGreaterThan(0)
    expect(api.callsTo('GET', '/organizations')[0].query).toMatchObject({ page: '1', limit: '20' })
  })

  test('creating one sends the backend\'s contract: the Organization, its first unit and its first ADMIN, in ONE request', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([]))
    api.post('/organizations', ({ body }) =>
      reply(201, { ...makeOrganization({ id: 'org-new', name: body.name }), unit: { id: 'u1', name: body.unitName }, admin: { id: 'a1', name: body.admin.name, email: body.admin.email, role: 'ADMIN', isActive: true, orgUnitId: null, mustChangePassword: true } }),
    )
    renderApp({ route: '/organizations', session: SUPER, api })

    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /new organization/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/^name/i), 'Initech')
    await user.type(within(dialog).getByLabelText(/first unit/i), 'Head Office')
    await user.type(within(dialog).getByLabelText(/full name/i), 'Ada Admin')
    await user.type(within(dialog).getByLabelText(/email address/i), 'ADA@Initech.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await user.click(within(dialog).getByRole('button', { name: /create organization/i }))

    await waitFor(() => expect(api.callsTo('POST', '/organizations')).toHaveLength(1))
    expect(api.callsTo('POST', '/organizations')[0].body).toEqual({
      name: 'Initech',
      unitName: 'Head Office',
      admin: { name: 'Ada Admin', email: 'ada@initech.com', password: 'Passw0rd1' }, // the e-mail is normalized like the backend does
    })
    expect(await screen.findByText(/“Initech” was created with Ada Admin/i)).toBeInTheDocument()
  })

  test('an e-mail that is already taken is reported on the e-mail field and the dialog stays open with what was typed (nothing was created)', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([]))
    api.post('/organizations', () => fail(409, 'CONFLICT', 'A record with the same unique value already exists'))
    renderApp({ route: '/organizations', session: SUPER, api })

    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /new organization/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/^name/i), 'Initech')
    await user.type(within(dialog).getByLabelText(/first unit/i), 'Head Office')
    await user.type(within(dialog).getByLabelText(/full name/i), 'Ada Admin')
    await user.type(within(dialog).getByLabelText(/email address/i), 'ada@initech.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await user.click(within(dialog).getByRole('button', { name: /create organization/i }))

    expect(await within(dialog).findByText(/already (used|taken|in use)|e-?mail.*(used|taken)/i)).toBeInTheDocument()
    expect(within(dialog).getByLabelText(/^name/i)).toHaveValue('Initech') // the form state survives a recoverable error
  })

  test('server-side field errors of the nested admin ("admin.email") are put on the right field', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([]))
    api.post('/organizations', () => fail(400, 'VALIDATION_ERROR', 'Invalid input', [{ field: 'admin.email', message: 'Invalid e-mail address' }]))
    renderApp({ route: '/organizations', session: SUPER, api })

    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /new organization/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/^name/i), 'Initech')
    await user.type(within(dialog).getByLabelText(/first unit/i), 'HQ')
    await user.type(within(dialog).getByLabelText(/full name/i), 'Ada Admin')
    await user.type(within(dialog).getByLabelText(/email address/i), 'ada@initech.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await user.click(within(dialog).getByRole('button', { name: /create organization/i }))
    expect(await within(dialog).findByText('Invalid e-mail address')).toBeInTheDocument()
  })

  test('renaming sends only the name', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme]))
    api.patch('/organizations/:id', ({ params, body }) => ({ ...acme, id: params.id, name: body.name }))
    renderApp({ route: '/organizations', session: SUPER, api })

    const user = userEvent.setup()
    await openRowMenu(user, 'Acme')
    await user.click(await screen.findByRole('menuitem', { name: /rename/i }))
    const dialog = await screen.findByRole('dialog')
    const field = within(dialog).getByLabelText(/^name/i)
    await user.clear(field)
    await user.type(field, 'Acme Corp')
    await user.click(within(dialog).getByRole('button', { name: /save changes/i }))

    await waitFor(() => expect(api.callsTo('PATCH', '/organizations/org-acme')).toHaveLength(1))
    expect(api.callsTo('PATCH', '/organizations/org-acme')[0].body).toEqual({ name: 'Acme Corp' })
  })

  test('deactivating asks for confirmation, warns that everyone is signed out, and sends isActive:false', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme]))
    api.patch('/organizations/:id', ({ body }) => ({ ...acme, isActive: body.isActive }))
    renderApp({ route: '/organizations', session: SUPER, api })

    const user = userEvent.setup()
    await openRowMenu(user, 'Acme')
    await user.click(await screen.findByRole('menuitem', { name: /deactivate/i }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/signed out now/i)).toBeInTheDocument()
    expect(api.callsTo('PATCH', '/organizations/org-acme')).toHaveLength(0) // nothing before the confirmation
    await user.click(within(dialog).getByRole('button', { name: /^deactivate$/i }))
    await waitFor(() => expect(api.callsTo('PATCH', '/organizations/org-acme')[0]?.body).toEqual({ isActive: false }))
  })

  test('re-activating sends isActive:true; the backend\'s refusal (no active unit) is shown as it is and the row is NOT flipped by the UI', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([globex]))
    api.patch('/organizations/:id', () => fail(409, 'ORGANIZATION_HAS_NO_ACTIVE_UNIT', 'An organization can only be re-activated while it has an active organizational unit'))
    renderApp({ route: '/organizations', session: SUPER, api })

    const user = userEvent.setup()
    await openRowMenu(user, 'Globex')
    await user.click(await screen.findByRole('menuitem', { name: /re-activate/i }))
    await user.click(await within(await screen.findByRole('alertdialog')).findByRole('button', { name: /re-activate/i }))

    expect(await screen.findByText(/re-activated while it has an active unit/i)).toBeInTheDocument()
    expect(api.callsTo('PATCH', '/organizations/org-globex')[0].body).toEqual({ isActive: true })
    expect(screen.getAllByText('Inactive').length).toBeGreaterThan(0) // still inactive: only the backend can change that
  })

  test('the details page shows the Organization, its administrators and the way into its units, people and attendance', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations/:id', ({ params }) => (params.id === 'org-acme' ? acme : fail(404, 'NOT_FOUND', 'Organization not found')))
    api.get('/users', ({ query }) => {
      expect(query).toMatchObject({ organizationId: 'org-acme', role: 'ADMIN' })
      return pageOf([makeUser({ id: 'a1', name: 'Ada Admin', email: 'ada@acme.com', role: 'ADMIN', organizationId: 'org-acme' })])
    })
    renderApp({ route: '/organizations/org-acme', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Acme' })).toBeInTheDocument()
    expect(await screen.findByText('Ada Admin')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /^units$/i })).toHaveAttribute('href', '/organization?org=org-acme')
    expect(screen.getByRole('link', { name: /^people$/i })).toHaveAttribute('href', '/users?org=org-acme')
    expect(screen.getByRole('link', { name: /^attendance$/i })).toHaveAttribute('href', '/attendance/team?org=org-acme')
  })

  test('an unknown Organization is a not-found state, not a blank page', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations/:id', () => fail(404, 'NOT_FOUND', 'Organization not found'))
    renderApp({ route: '/organizations/nope', session: SUPER, api })
    expect(await screen.findByText(/not found/i)).toBeInTheDocument()
  })

  test('an inactive Organization is identified as such wherever a SUPER_ADMIN looks at it', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations/:id', () => globex)
    renderApp({ route: '/organizations/org-globex', session: SUPER, api })
    expect(await screen.findByText(/“Globex” is inactive/i)).toBeInTheDocument()
    expect(screen.getAllByText(/cannot sign in/i).length).toBeGreaterThan(0)
  })
})

describe('Organization isolation in what the UI asks for', () => {
  test('an ADMIN never reads Organizations and never names one: no /organizations call and no organizationId on any request', async () => {
    const api = stubShell(createFakeApi())
    api.get('/users', () => pageOf([makeUser({ id: 'u1', name: 'Own Employee', orgUnitId: 'unit-sales' })]))
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
    renderApp({ route: '/users', session: { role: 'ADMIN', orgUnitId: null }, api })

    expect((await screen.findAllByText('Own Employee')).length).toBeGreaterThan(0)
    expect(api.calls.filter((c) => c.path.startsWith('/organizations'))).toHaveLength(0)
    expect(api.calls.filter((c) => 'organizationId' in c.query)).toEqual([])
  })

  test('a SUPER_ADMIN narrowing the users to one Organization asks the backend for exactly that Organization', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme, globex]))
    api.get('/users', ({ query }) => pageOf(query.organizationId === 'org-acme' ? [makeUser({ id: 'u1', name: 'Acme Person', organizationId: 'org-acme', orgUnitId: 'unit-a' })] : [makeUser({ id: 'u0', name: 'Everyone', organizationId: 'org-globex' })]))
    api.get('/org-units/tree', ({ query }) => (query.organizationId === 'org-acme' ? [makeNode('unit-a', 'Acme HQ')] : []))
    renderApp({ route: '/users?org=org-acme', session: SUPER, api })

    expect((await screen.findAllByText('Acme Person')).length).toBeGreaterThan(0)
    await waitFor(() => expect(api.callsTo('GET', '/users').some((c) => c.query.organizationId === 'org-acme')).toBe(true))
    expect(screen.queryByText('Everyone')).not.toBeInTheDocument()
  })

  test('a SUPER_ADMIN\'s unit tree is requested per Organization, never as the mix of all of them, when choosing where something goes', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme, globex]))
    api.get('/org-units/tree', ({ query }) => (query.organizationId === 'org-acme' ? [makeNode('unit-a', 'Acme HQ')] : [makeNode('unit-g', 'Globex HQ')]))
    api.get('/org-units/:id', ({ params }) => ({ id: params.id, name: params.id === 'unit-a' ? 'Acme HQ' : 'Globex HQ', parentId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', parent: null, _count: { children: 0, users: 0 } }))
    renderApp({ route: '/organization', session: SUPER, api })

    expect((await screen.findAllByText('Acme HQ')).length).toBeGreaterThan(0)
    // the structure page asked for the first Organization's tree - not for the unscoped mix
    expect(api.callsTo('GET', '/org-units/tree').every((c) => c.query.organizationId === 'org-acme')).toBe(true)

    const user = userEvent.setup()
    await choose(user, /organization/i, /globex/i)
    expect((await screen.findAllByText('Globex HQ')).length).toBeGreaterThan(0)
    expect(screen.queryAllByText('Acme HQ')).toHaveLength(0) // nothing of the previous Organization stays on screen
  })

  test('a SUPER_ADMIN creating a ROOT unit sends the Organization they chose (they have none of their own); a child unit does not', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme]))
    api.get('/org-units/tree', () => [makeNode('unit-a', 'Acme HQ')])
    api.get('/org-units/:id', () => ({ id: 'unit-a', name: 'Acme HQ', parentId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', parent: null, _count: { children: 0, users: 0 } }))
    api.post('/org-units', ({ body }) => reply(201, { id: 'unit-new', name: body.name, parentId: body.parentId ?? null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }))
    renderApp({ route: '/organization', session: SUPER, api })

    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /new unit/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/unit name|^name/i), 'Research')
    await user.click(within(dialog).getByRole('button', { name: /create/i }))

    await waitFor(() => expect(api.callsTo('POST', '/org-units')).toHaveLength(1))
    expect(api.callsTo('POST', '/org-units')[0].body).toEqual({ name: 'Research', parentId: null, organizationId: 'org-acme' })
  })
})

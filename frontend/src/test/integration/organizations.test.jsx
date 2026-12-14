import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { createFakeApi, fail, makeNode, makeOrganization, makeUser, pageOf, reply } from '../fakeApi'
import { operationalCalls, renderApp } from '../render'
import { stubShell, unitDetail } from '../stubs'

const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null }
const acme = makeOrganization({ id: 'org-acme', name: 'Acme' })
const globex = makeOrganization({ id: 'org-globex', name: 'Globex', isActive: false })

const openRowMenu = async (user, name) => {
  const trigger = (await screen.findAllByRole('button', { name: new RegExp(`actions for ${name}`, 'i') }))[0]
  await user.click(trigger)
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

  test('creating one sends the backend\'s strict contract: the Organization and its first ADMIN in ONE request, and NO unit (it is born in setup)', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([]))
    api.post('/organizations', ({ body }) =>
      reply(201, { ...makeOrganization({ id: 'org-new', name: body.name, setupComplete: false }), admin: { id: 'a1', name: body.admin.name, email: body.admin.email, role: 'ADMIN', isActive: true, orgUnitId: null, mustChangePassword: true } }),
    )
    renderApp({ route: '/organizations', session: SUPER, api })

    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /new organization/i }))[0])
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByLabelText(/first unit|unit name/i)).not.toBeInTheDocument() // the unit is the administrator's to create
    expect(within(dialog).getByText(/creates its first unit after signing in/i)).toBeInTheDocument()
    await user.type(within(dialog).getByLabelText(/^name/i), 'Initech')
    await user.type(within(dialog).getByLabelText(/full name/i), 'Ada Admin')
    await user.type(within(dialog).getByLabelText(/email address/i), 'ADA@Initech.com')
    await user.type(within(dialog).getByLabelText(/initial password/i), 'Passw0rd1')
    await user.click(within(dialog).getByRole('button', { name: /create organization/i }))

    await waitFor(() => expect(api.callsTo('POST', '/organizations')).toHaveLength(1))
    expect(api.callsTo('POST', '/organizations')[0].body).toEqual({
      name: 'Initech',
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

  test('the details page shows the Organization and its administrators, and leads to nothing operational: no units, people or attendance of it, and no request for them', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations/:id', ({ params }) => (params.id === 'org-acme' ? acme : fail(404, 'NOT_FOUND', 'Organization not found')))
    api.get('/users', ({ query }) => {
      expect(query).toMatchObject({ organizationId: 'org-acme', role: 'ADMIN' })
      return pageOf([makeUser({ id: 'a1', name: 'Ada Admin', email: 'ada@acme.com', role: 'ADMIN', organizationId: 'org-acme' })])
    })
    renderApp({ route: '/organizations/org-acme', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Acme' })).toBeInTheDocument()
    expect(await screen.findByText('Ada Admin')).toBeInTheDocument()
    for (const name of [/^units$/i, /^people$/i, /^attendance$/i]) expect(screen.queryByRole('link', { name })).not.toBeInTheDocument()
    expect(screen.getAllByRole('link').filter((link) => /[?&]org=/.test(link.getAttribute('href')))).toEqual([]) // nothing opens another screen "in" this Organization
    expect(operationalCalls(api)).toEqual([])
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

  test('the platform identity has no unit structure: /organization is denied and no operational request is made, with or without an Organization named', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme, globex]))
    renderApp({ route: '/organization?org=org-acme', session: SUPER, api })

    expect((await screen.findAllByText(/access denied/i)).length).toBeGreaterThan(0)
    expect(operationalCalls(api)).toEqual([])
  })

  test('an ADMIN creating a ROOT unit sends the name and parentId and NEVER an organizationId (the Organization is the caller\'s own)', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => [makeNode('unit-a', 'Acme HQ')])
    api.get('/org-units/:id', () => unitDetail('unit-a', 'Acme HQ'))
    api.post('/org-units', ({ body }) => reply(201, { id: 'unit-new', name: body.name, parentId: body.parentId ?? null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }))
    renderApp({ route: '/organization', session: { role: 'ADMIN', orgUnitId: null }, api })

    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: /new unit/i }))[0])
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/unit name|^name/i), 'Research')
    await user.click(within(dialog).getByRole('button', { name: /create/i }))

    await waitFor(() => expect(api.callsTo('POST', '/org-units')).toHaveLength(1))
    expect(api.callsTo('POST', '/org-units')[0].body).toEqual({ name: 'Research', parentId: null })
    expect(api.calls.filter((c) => c.path.startsWith('/org-units') && 'organizationId' in c.query)).toEqual([]) // the tree is parameterless too
  })
})

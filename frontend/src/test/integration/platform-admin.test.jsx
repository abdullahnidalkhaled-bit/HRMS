import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { createFakeApi, fail, makeNode, makeOrganization, makeUser, pageOf } from '../fakeApi'
import { operationalCalls, renderApp } from '../render'
import { stubShell } from '../stubs'

// The platform identity (SUPER_ADMIN) manages Organizations and the administrators who run them, and nothing operational: no units, people, attendance or transfers.
// The fake backend answers every operational route 403 for it (see render.jsx), and these tests also assert that none was even asked.

const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null, name: 'Sam Super' }
const ADMIN = { role: 'ADMIN', orgUnitId: null }

const acme = makeOrganization({ id: 'org-acme', name: 'Acme' })
const initech = makeOrganization({ id: 'org-initech', name: 'Initech', setupComplete: false })
const globex = makeOrganization({ id: 'org-globex', name: 'Globex', isActive: false })
const ada = makeUser({ id: 'adm-ada', name: 'Ada Admin', email: 'ada@acme.com', role: 'ADMIN', orgUnitId: null, organizationId: 'org-acme' })

/** The two list endpoints the platform pages read. Counts are `meta.total` of 1-row pages, exactly like the real ones. */
function platformApi() {
  const api = stubShell(createFakeApi())
  api.get('/organizations', ({ query }) => {
    if (query.isActive === 'true') return pageOf([acme], { limit: 1, total: 5 })
    if (query.setupComplete === 'false') return pageOf([initech], { limit: 1, total: 2 })
    return pageOf([initech, acme, globex], { limit: Number(query.limit ?? 20), total: 7 })
  })
  api.get('/users', ({ query }) => (query.isActive === 'true' ? pageOf([ada], { limit: 1, total: 6 }) : pageOf([ada], { limit: Number(query.limit ?? 20), total: 8 })))
  return api
}

const figures = () => within(screen.getByRole('region', { name: /key figures/i }))

describe('the platform dashboard', () => {
  test('shows the figures of the Organizations and their administrators from the real list endpoints, and nothing operational', async () => {
    const api = platformApi()
    renderApp({ route: '/', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: /good (morning|afternoon|evening), sam/i })).toBeInTheDocument()
    expect(screen.getByText(/platform overview/i)).toBeInTheDocument()
    await waitFor(() => expect(figures().getByText('7')).toBeInTheDocument()) // Organizations, in total
    expect(figures().getByText('5 active · 2 inactive')).toBeInTheDocument()
    expect(figures().getByText('2')).toBeInTheDocument() // awaiting setup
    expect(figures().getByText('Organizations without a first unit')).toBeInTheDocument()
    expect(figures().getByText('8')).toBeInTheDocument() // administrators
    expect(figures().getByText('6 active · 2 inactive')).toBeInTheDocument()

    // the newest Organizations, each with its setup state
    const newest = within(await screen.findByRole('region', { name: /newest organizations/i }))
    expect(newest.getByRole('link', { name: 'Initech' })).toHaveAttribute('href', '/organizations/org-initech')
    expect(newest.getByText('Setup pending')).toBeInTheDocument()
    expect(newest.getAllByText('Setup complete').length).toBeGreaterThan(0)

    // what was asked: page-1 lists and 1-row counts of Organizations, administrators only for the users, and no operational route
    const organizationCalls = api.callsTo('GET', '/organizations').map((c) => c.query)
    expect(organizationCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ page: '1', limit: '5' }),
        expect.objectContaining({ page: '1', limit: '1', isActive: 'true' }),
        expect.objectContaining({ page: '1', limit: '1', setupComplete: 'false' }),
      ]),
    )
    expect(api.callsTo('GET', '/users').length).toBeGreaterThan(0)
    expect(api.callsTo('GET', '/users').every((c) => c.query.role === 'ADMIN')).toBe(true)
    expect(operationalCalls(api)).toEqual([])
    expect(screen.queryByRole('button', { name: /check in|check out/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/checked in right now|present today/i)).not.toBeInTheDocument()
  })

  test('a figure that could not be read shows a dash and the reason, never an invented number; the others stay', async () => {
    const api = platformApi()
    api.get('/users', () => fail(429, 'TOO_MANY_REQUESTS', 'Slow down'))
    renderApp({ route: '/', session: SUPER, api })

    await waitFor(() => expect(figures().getByText('7')).toBeInTheDocument())
    expect(figures().getAllByText('—').length).toBeGreaterThan(0)
    expect(figures().queryByText('8')).not.toBeInTheDocument()
  })

  test('with no Organization yet it says so', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([]))
    renderApp({ route: '/', session: SUPER, api })
    const newest = within(await screen.findByRole('region', { name: /newest organizations/i }))
    expect(await newest.findByText('No Organizations yet')).toBeInTheDocument()
  })

  test('the operational dashboard of an ADMIN has no Organizations figure and never reads Organizations', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
    renderApp({ route: '/', session: ADMIN, api })
    await waitFor(() => expect(api.callsTo('GET', '/users').length).toBeGreaterThan(0))
    expect(within(await screen.findByRole('region', { name: /key figures/i })).queryByText(/^organizations$/i)).not.toBeInTheDocument()
    expect(api.calls.filter((c) => c.path.startsWith('/organizations'))).toEqual([])
  })
})

describe('Organizations: the setup state', () => {
  test('every row says whether its setup is complete', async () => {
    const api = platformApi()
    renderApp({ route: '/organizations', session: SUPER, api })
    expect((await screen.findAllByText('Initech')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('Setup pending').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Setup complete').length).toBeGreaterThan(0)
  })

  test('choosing "Setup pending" asks the backend for exactly the Organizations whose setup is not complete', async () => {
    const api = platformApi()
    renderApp({ route: '/organizations', session: SUPER, api })
    await screen.findAllByText('Initech')
    expect(api.callsTo('GET', '/organizations').every((c) => !('setupComplete' in c.query))).toBe(true) // no filter, no parameter

    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: 'Setup' }))
    await user.click(await screen.findByRole('option', { name: 'Setup pending' }))
    await waitFor(() => expect(api.callsTo('GET', '/organizations').some((c) => c.query.setupComplete === 'false' && c.query.limit === '20')).toBe(true))
  })

  test('the filter can come from the address (the dashboard links to it) and "Setup complete" sends true', async () => {
    const api = platformApi()
    renderApp({ route: '/organizations?setup=pending', session: SUPER, api })
    await screen.findAllByText('Initech')
    expect(api.callsTo('GET', '/organizations')[0].query.setupComplete).toBe('false')

    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: 'Setup' }))
    await user.click(await screen.findByRole('option', { name: 'Setup complete' }))
    await waitFor(() => expect(api.callsTo('GET', '/organizations').some((c) => c.query.setupComplete === 'true')).toBe(true))
  })

  test('the details page of an Organization in setup explains what that means and says it has not been completed', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations/:id', () => initech)
    api.get('/users', () => pageOf([]))
    renderApp({ route: '/organizations/org-initech', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Initech' })).toBeInTheDocument()
    expect(screen.getByText(/“Initech” is still in setup/)).toBeInTheDocument()
    expect(screen.getByText(/has not created the first unit yet/i)).toBeInTheDocument()
    expect(screen.getAllByText('Setup pending').length).toBeGreaterThan(0)
    expect(screen.getByText('Not yet')).toBeInTheDocument() // the date setup was completed
  })

  test('a completed Organization has no setup notice and shows when it was completed', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations/:id', () => acme)
    api.get('/users', () => pageOf([]))
    renderApp({ route: '/organizations/org-acme', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Acme' })).toBeInTheDocument()
    expect(screen.queryByText(/still in setup/i)).not.toBeInTheDocument()
    expect(screen.getByText('Setup completed')).toBeInTheDocument()
    expect(screen.queryByText('Not yet')).not.toBeInTheDocument()
  })
})

describe('the administrators (the users page of the platform identity)', () => {
  test('the page is "Administrators": no role filter, no unit filter, no unit or role column, and the Organization is how they are told apart', async () => {
    const api = platformApi()
    renderApp({ route: '/users', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Administrators' })).toBeInTheDocument()
    expect((await screen.findAllByText('Ada Admin')).length).toBeGreaterThan(0)
    expect(screen.getByRole('combobox', { name: /^organization$/i })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: /^status$/i })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /^role$/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /organizational unit/i })).not.toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: /^organization$/i })).toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: /organizational unit/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: /^role$/i })).not.toBeInTheDocument()
    expect(operationalCalls(api)).toEqual([])
  })

  test('the Organization column names the Organization from the ids the backend sent', async () => {
    const api = platformApi()
    renderApp({ route: '/users', session: SUPER, api })
    const row = await waitFor(() => {
      const found = screen.getAllByRole('row').find((r) => within(r).queryByText('Ada Admin')) // the skeleton rows come first
      expect(found).toBeTruthy()
      return found
    })
    expect(await within(row).findByText('Acme')).toBeInTheDocument()
  })

  test('a role or unit left in the address is never sent: the backend lists administrators and nothing else', async () => {
    const api = platformApi()
    renderApp({ route: '/users?role=EMPLOYEE&unit=unit-sales&org=org-acme', session: SUPER, api })
    await screen.findAllByText('Ada Admin')
    await waitFor(() => expect(api.callsTo('GET', '/users').some((c) => c.query.organizationId === 'org-acme')).toBe(true)) // the Organization filter is honoured
    for (const call of api.callsTo('GET', '/users')) {
      expect(call.query).not.toHaveProperty('role')
      expect(call.query).not.toHaveProperty('orgUnitId')
    }
    expect(operationalCalls(api)).toEqual([])
  })

  test('with no administrators it says so and offers to add one', async () => {
    const api = stubShell(createFakeApi())
    api.get('/organizations', () => pageOf([acme]))
    api.get('/users', () => pageOf([]))
    renderApp({ route: '/users', session: SUPER, api })
    expect(await screen.findByText('No administrators yet')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /add administrator/i }).length).toBeGreaterThan(0)
  })

  test('an ADMIN keeps the operational list: the role and unit filters, no Organization filter, and the title "Users"', async () => {
    const api = stubShell(createFakeApi())
    api.get('/org-units/tree', () => [makeNode('unit-sales', 'Sales')])
    api.get('/users', () => pageOf([makeUser({ id: 'emp-1', name: 'Eve Employee', orgUnitId: 'unit-sales' })]))
    renderApp({ route: '/users', session: ADMIN, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Users' })).toBeInTheDocument()
    await screen.findAllByText('Eve Employee')
    expect(screen.getByRole('combobox', { name: /^role$/i })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: /organizational unit/i })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /^organization$/i })).not.toBeInTheDocument()
    expect(api.calls.filter((c) => c.path.startsWith('/organizations'))).toEqual([])
  })
})

describe('an administrator\'s account, seen by the platform identity', () => {
  test('is the account and its Organization, with no unit, attendance, transfer or assignment section and no request for any', async () => {
    const api = platformApi()
    api.get('/users/:id', () => ada)
    api.get('/organizations/:id', () => acme)
    renderApp({ route: '/users/adm-ada', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Ada Admin' })).toBeInTheDocument()
    expect(await screen.findByText('Acme')).toBeInTheDocument() // the Organization of the account
    expect(screen.getByRole('link', { name: /back to administrators/i })).toHaveAttribute('href', '/users')
    expect(screen.queryByText(/organizational unit/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /attendance history|transfer history|assignment history/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /transfer|assign/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^edit$/i })).toBeInTheDocument() // what the platform identity may do is still offered
    expect(operationalCalls(api)).toEqual([])
  })
})

describe('every screen the platform identity can reach is free of operational requests', () => {
  test.each([
    ['the dashboard', '/'],
    ['the Organizations', '/organizations'],
    ['one Organization', '/organizations/org-acme'],
    ['the administrators', '/users'],
    ['one administrator', '/users/adm-ada'],
    ['its own profile', '/profile'],
    ['the settings', '/settings'],
  ])('%s', async (_name, route) => {
    const api = platformApi()
    api.get('/users/:id', ({ params }) => (params.id === 'adm-ada' ? ada : makeUser({ id: params.id, name: 'Sam Super', role: 'SUPER_ADMIN', orgUnitId: null })))
    api.get('/organizations/:id', () => acme)
    renderApp({ route, session: { ...SUPER, id: 'user-me' }, api })

    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(1)) // the app started (a screen like the settings reads nothing else)
    await new Promise((resolve) => setTimeout(resolve, 50)) // anything a late effect would still ask for
    expect(operationalCalls(api)).toEqual([])
    expect(api.calls.filter((c) => c.status === 403)).toEqual([]) // and nothing was refused either
  })
})

describe('one route, two names', () => {
  test('the page title and breadcrumb of /users say "Administrators" to the platform identity and "Users" to everybody else', async () => {
    const superApi = platformApi()
    const view = renderApp({ route: '/users', session: SUPER, api: superApi })
    await screen.findByRole('heading', { level: 1, name: 'Administrators' })
    await waitFor(() => expect(document.title).toMatch(/^Administrators/))
    expect(within(screen.getByRole('navigation', { name: /breadcrumb/i })).getByText('Administrators')).toBeInTheDocument()
    view.unmount()

    const adminApi = stubShell(createFakeApi())
    adminApi.get('/users', () => pageOf([]))
    renderApp({ route: '/users', session: ADMIN, api: adminApi })
    await screen.findByRole('heading', { level: 1, name: 'Users' })
    await waitFor(() => expect(document.title).toMatch(/^Users/))
    expect(within(screen.getByRole('navigation', { name: /breadcrumb/i })).getByText('Users')).toBeInTheDocument()
  })
})

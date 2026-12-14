import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { sessionStore } from '@/lib/session'
import { createFakeApi, fail, makeUser, pageOf } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell } from '../stubs'

const navigation = () => within(screen.getByRole('navigation', { name: /main navigation/i }))
const linkNames = () => navigation().getAllByRole('link').map((link) => link.textContent.trim())

describe('signing in', () => {
  test('a user signs in with e-mail and password, lands on their dashboard, and the session keeps the token and the user', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/login', ({ body }) => {
      expect(body).toEqual({ email: 'eve@example.com', password: 'Passw0rd1' })
      return { token: 'jwt-1', user: { id: 'user-eve', name: 'Eve Employee', email: 'eve@example.com', role: 'EMPLOYEE', mustChangePassword: false } }
    })
    api.get('/auth/me', () => ({
      user: { id: 'user-eve', role: 'EMPLOYEE', orgUnitId: 'unit-sales', isActive: true, mustChangePassword: false, organization: { setupComplete: true }, modules: ['ATTENDANCE'] },
    }))
    renderApp({ route: '/login', api })

    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/email address/i), 'eve@example.com')
    await user.type(screen.getByLabelText(/^password/i), 'Passw0rd1')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    expect(await screen.findByRole('heading', { level: 1, name: /eve/i })).toBeInTheDocument()
    expect(sessionStore.getToken()).toBe('jwt-1')
    // the login answer has no unit and no organization state: the session also took /auth/me, which has both
    expect(sessionStore.get().user).toMatchObject({
      id: 'user-eve',
      role: 'EMPLOYEE',
      orgUnitId: 'unit-sales',
      organization: { setupComplete: true },
      modules: ['ATTENDANCE'],
    })
  })

  test('wrong credentials are shown as the backend\'s single "invalid email or password" answer, and nobody is signed in', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/login', () => fail(401, 'INVALID_CREDENTIALS', 'Invalid email or password'))
    renderApp({ route: '/login', api })

    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/email address/i), 'eve@example.com')
    await user.type(screen.getByLabelText(/^password/i), 'wrong-pass1')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    expect(await screen.findByText(/email address or password is incorrect/i)).toBeInTheDocument()
    expect(sessionStore.getToken()).toBeNull()
  })

  test('a 429 shows the wait the backend asked for and keeps the form from being hammered', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/login', () => fail(429, 'TOO_MANY_REQUESTS', 'Too many attempts', undefined, { 'retry-after': '30' }))
    renderApp({ route: '/login', api })

    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/email address/i), 'eve@example.com')
    await user.type(screen.getByLabelText(/^password/i), 'Passw0rd1')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    expect(await screen.findByText(/try again in/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /sign in/i })).toBeDisabled()
  })
})

describe('navigation shows each role exactly what the backend lets it use', () => {
  const cases = [
    // the platform identity manages Organizations and the people who administer them, and has nothing operational: no units, no attendance, no "Users"
    { role: 'SUPER_ADMIN', has: ['Dashboard', 'Organizations', 'Administrators', 'My profile', 'Settings'], lacks: ['Users', 'Org structure', 'Team attendance', 'My attendance'] },
    { role: 'ADMIN', has: ['Dashboard', 'Users', 'Org structure', 'Team attendance'], lacks: ['Organizations', 'Administrators', 'My attendance'] },
    { role: 'MANAGER', has: ['Dashboard', 'Users', 'Org structure', 'My attendance', 'Team attendance'], lacks: ['Organizations'] },
    { role: 'EMPLOYEE', has: ['Dashboard', 'Org structure', 'My attendance'], lacks: ['Organizations', 'Users', 'Team attendance'] },
  ]

  test.each(cases)('$role', async ({ role, has, lacks }) => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/', session: { role, orgUnitId: role === 'ADMIN' || role === 'SUPER_ADMIN' ? null : 'unit-sales' }, api })
    await screen.findByRole('navigation', { name: /main navigation/i })
    await waitFor(() => expect(linkNames().length).toBeGreaterThan(2))
    const names = linkNames()
    for (const label of has) expect(names, `${role} should see "${label}"`).toContain(label)
    for (const label of lacks) expect(names, `${role} must not see "${label}"`).not.toContain(label)
  })

  test('the role is shown in the sidebar footer with the four-role wording', async () => {
    renderApp({ route: '/', session: { role: 'SUPER_ADMIN', name: 'Sam Super', orgUnitId: null }, api: stubShell(createFakeApi()) })
    expect(await screen.findByText('Super administrator')).toBeInTheDocument()
  })
})

describe('routes the role may not open', () => {
  test.each([
    ['EMPLOYEE', '/users', 'GET', '/users'],
    ['EMPLOYEE', '/attendance/team', 'GET', '/attendance'],
    ['ADMIN', '/organizations', 'GET', '/organizations'],
    ['MANAGER', '/organizations', 'GET', '/organizations'],
    ['EMPLOYEE', '/organizations', 'GET', '/organizations'],
    ['ADMIN', '/attendance', 'GET', '/attendance/me'],
    ['SUPER_ADMIN', '/attendance', 'GET', '/attendance/me'],
    ['SUPER_ADMIN', '/attendance/team', 'GET', '/attendance'],
    ['SUPER_ADMIN', '/organization', 'GET', '/org-units/tree'],
  ])('%s opening %s sees access denied and the page makes no data request', async (role, route, method, path) => {
    const api = stubShell(createFakeApi())
    renderApp({ route, session: { role, orgUnitId: role === 'ADMIN' || role === 'SUPER_ADMIN' ? null : 'unit-sales' }, api })
    expect(await screen.findByText(/access denied/i)).toBeInTheDocument()
    expect(api.callsTo(method, path)).toHaveLength(0)
  })

  test('a route the role may open does call the backend (the guard is not just hiding everything)', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/organizations', session: { role: 'SUPER_ADMIN', orgUnitId: null }, api })
    await screen.findByRole('heading', { level: 1, name: 'Organizations' })
    await waitFor(() => expect(api.callsTo('GET', '/organizations').length).toBeGreaterThan(0))
  })
})

describe('an ended session', () => {
  test('an expired token (401 on the first check) sends the user to sign in with a notice, and nothing of the page stays', async () => {
    const api = stubShell(createFakeApi())
    api.get('/auth/me', () => fail(401, 'UNAUTHENTICATED', 'Invalid or expired token'))
    renderApp({ route: '/users', session: { role: 'ADMIN', orgUnitId: null }, api })

    expect(await screen.findByText(/your session has ended/i)).toBeInTheDocument()
    expect(sessionStore.getToken()).toBeNull()
    expect(screen.queryByRole('navigation', { name: /main navigation/i })).not.toBeInTheDocument()
  })

  test('a token revoked while the app is open (401 on a later request) ends the session and removes the loaded data from the screen', async () => {
    const api = stubShell(createFakeApi())
    let revoked = false
    api.get('/users', () => (revoked ? fail(401, 'UNAUTHENTICATED', 'Invalid or expired token') : pageOf([makeUser({ id: 'u1', name: 'Visible Person', email: 'v@example.com', orgUnitId: 'unit-sales' })])))
    renderApp({ route: '/users', session: { role: 'ADMIN', orgUnitId: null }, api })

    expect((await screen.findAllByText('Visible Person')).length).toBeGreaterThan(0) // the table and the phone cards both exist in the DOM

    revoked = true
    // another request after the revocation: a search refetches the list
    const user = userEvent.setup()
    await user.type(screen.getByPlaceholderText(/search/i), 'v')

    expect(await screen.findByText(/your session has ended/i)).toBeInTheDocument()
    expect(screen.queryAllByText('Visible Person')).toHaveLength(0)
    expect(sessionStore.getToken()).toBeNull()
  })

  test('signing out revokes the token on the server and clears the session', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/logout', () => ({ status: 204 }))
    renderApp({ route: '/', session: { role: 'EMPLOYEE' }, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /account menu/i }))
    await user.click(await screen.findByRole('menuitem', { name: /sign out/i }))
    await waitFor(() => expect(api.callsTo('POST', '/auth/logout')).toHaveLength(1))
    await waitFor(() => expect(sessionStore.getToken()).toBeNull())
  })
})

describe('a forced password change', () => {
  const mustChange = { role: 'EMPLOYEE', mustChangePassword: true }

  test('everything is closed behind the change-password page: the user is sent there from any route and no other request is made', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/attendance', session: mustChange, api })
    expect(await screen.findByRole('heading', { name: /choose your own password/i })).toBeInTheDocument()
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /auth/me']) // the only call the backend allows besides logout and the own PATCH
  })

  test('changing the password sends the temporary and the new one to the user\'s OWN record, then ends the session (every token is revoked)', async () => {
    const api = stubShell(createFakeApi())
    api.patch('/users/:id', ({ params, body }) => {
      expect(params.id).toBe('user-me')
      expect(body).toEqual({ currentPassword: 'Temp0rary1', password: 'BrandNew2x' })
      return makeUser({ id: 'user-me' })
    })
    renderApp({ route: '/change-password', session: mustChange, api })

    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/temporary password/i), 'Temp0rary1')
    await user.type(screen.getByLabelText(/^new password/i), 'BrandNew2x')
    await user.type(screen.getByLabelText(/confirm new password/i), 'BrandNew2x')
    await user.click(screen.getByRole('button', { name: /^change password$/i }))

    expect(await screen.findByText(/your password was changed/i)).toBeInTheDocument()
    expect(sessionStore.getToken()).toBeNull()
  })

  test('a password that breaks the backend policy is stopped before any request', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/change-password', session: mustChange, api })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/temporary password/i), 'Temp0rary1')
    await user.type(screen.getByLabelText(/^new password/i), 'short')
    await user.type(screen.getByLabelText(/confirm new password/i), 'short')
    await user.click(screen.getByRole('button', { name: /^change password$/i }))
    expect(await screen.findAllByRole('alert')).not.toHaveLength(0)
    expect(api.callsTo('PATCH', '/users/user-me')).toHaveLength(0)
  })

  test('a wrong temporary password is reported on that field', async () => {
    const api = stubShell(createFakeApi())
    api.patch('/users/:id', () => fail(400, 'INVALID_CURRENT_PASSWORD', 'Current password is missing or incorrect'))
    renderApp({ route: '/change-password', session: mustChange, api })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/temporary password/i), 'Wrong0ne1')
    await user.type(screen.getByLabelText(/^new password/i), 'BrandNew2x')
    await user.type(screen.getByLabelText(/confirm new password/i), 'BrandNew2x')
    await user.click(screen.getByRole('button', { name: /^change password$/i }))
    expect(await screen.findByText(/current password is (wrong|incorrect)|temporary password is (wrong|incorrect)/i)).toBeInTheDocument()
  })

  test('a 403 PASSWORD_CHANGE_REQUIRED from any request moves the user to the change page (the backend flagged the account meanwhile)', async () => {
    const api = stubShell(createFakeApi())
    api.get('/attendance/me', () => fail(403, 'PASSWORD_CHANGE_REQUIRED', 'You must change your password before doing anything else'))
    renderApp({ route: '/attendance', session: { role: 'EMPLOYEE' }, api })
    expect(await screen.findByRole('heading', { name: /choose your own password/i })).toBeInTheDocument()
  })
})

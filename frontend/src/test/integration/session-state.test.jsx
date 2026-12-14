import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import { useAuth } from '@/contexts/AuthContext'
import { usePermissions } from '@/hooks/usePermissions'
import { queryClient } from '@/lib/queryClient'
import { sessionStore } from '@/lib/session'
import { api as http } from '@/services/apiClient'
import { createFakeApi, fail, makeUser } from '../fakeApi'
import { Providers, renderApp, signIn } from '../render'
import { stubShell } from '../stubs'

// What GET /auth/me says about the organization (its setup, its modules) can change while the app is open. The session keeps it, re-reads it when the backend refuses
// something because of it (MODULE_NOT_AVAILABLE, ORGANIZATION_SETUP_REQUIRED), and never asks again for the same answer.

const EMPLOYEE = { role: 'EMPLOYEE', orgUnitId: 'unit-sales' }

const meOf = (user, state) => ({
  user: { id: user.id, role: user.role, orgUnitId: user.orgUnitId, isActive: true, mustChangePassword: false, ...state },
})
const refusal = (code) => fail(403, code, code)

describe('a refusal that comes from the organization\'s state makes the session re-read /auth/me', () => {
  test('MODULE_NOT_AVAILABLE: ONE re-read, the new modules replace the old ones in the session, and the page says the module is not available', async () => {
    const api = stubShell(createFakeApi())
    let modules = ['ATTENDANCE']
    api.get('/auth/me', () => meOf({ id: 'user-me', ...EMPLOYEE }, { organization: { setupComplete: true }, modules }))
    api.get('/attendance/me', () => {
      modules = [] // the platform administrator withdrew the module: from now on /auth/me says so
      return refusal('MODULE_NOT_AVAILABLE')
    })
    renderApp({ route: '/attendance', session: EMPLOYEE, api })

    expect((await screen.findAllByText('Module not available')).length).toBeGreaterThan(0)
    await waitFor(() => expect(sessionStore.get().user.modules).toEqual([]))
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2) // the start of the app + the one re-read
  })

  test('the same refusal under the same state asks only once: the answer did not change, so asking again would loop', async () => {
    const api = stubShell(createFakeApi())
    api.get('/auth/me', () => meOf({ id: 'user-me', ...EMPLOYEE }, { organization: { setupComplete: true }, modules: ['ATTENDANCE'] })) // never changes
    api.get('/attendance/me', () => refusal('MODULE_NOT_AVAILABLE'))
    renderApp({ route: '/attendance', session: EMPLOYEE, api })
    await screen.findAllByText('Module not available')
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(2))

    for (let i = 0; i < 3; i++) await act(() => queryClient.refetchQueries({ queryKey: ['attendance'] }))
    expect(api.callsTo('GET', '/attendance/me').length).toBeGreaterThan(1) // it did ask the backend again...
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2) // ...but the session was not re-read again
  })

  // There used to be a third case here: a pending ADMIN on /users, refused, released by the re-read. An organization in setup now keeps its users on /setup, where nothing is
  // refused, so that state no longer exists; onboarding.test.jsx covers the release (the data shown only after the re-read) and the refusal that sends a user to /setup.
})

/** Shows the session and the permissions the way the screens read them, and a button that refreshes the session twice at once. */
function Probe({ onRefreshed }) {
  const { user, refreshSession } = useAuth()
  const permissions = usePermissions()
  return (
    <div>
      <output data-testid="state">
        {JSON.stringify({
          organization: permissions.organization,
          isSetupPending: permissions.isSetupPending,
          modules: permissions.modules,
          hasAttendance: permissions.hasModule('ATTENDANCE'),
          hasOther: permissions.hasModule('SOMETHING_ELSE'),
          isPlatformAdmin: permissions.isPlatformAdmin,
          role: user.role,
        })}
      </output>
      <button type="button" onClick={async () => onRefreshed(await Promise.all([refreshSession(), refreshSession()]))}>
        refresh twice
      </button>
    </div>
  )
}

const stateOf = () => JSON.parse(screen.getByTestId('state').textContent)

function mountProbe(session, answer, onRefreshed = () => {}) {
  sessionStore.clear()
  queryClient.clear()
  const api = createFakeApi()
  const user = signIn(session)
  api.get('/auth/me', answer ?? (() => meOf(user, { organization: user.organization, modules: user.modules })))
  render(<Providers><Probe onRefreshed={onRefreshed} /></Providers>) // not renderWithProviders: that one starts anonymous
  return { api, user }
}

describe('usePermissions exposes the organization\'s state', () => {
  test.each([
    ['an ADMIN of an organization still in setup', { role: 'ADMIN', orgUnitId: null, organization: { setupComplete: false }, modules: [] }, { isSetupPending: true, modules: [], hasAttendance: false }],
    ['an ADMIN of a completed organization', { role: 'ADMIN', orgUnitId: null, organization: { setupComplete: true }, modules: ['ATTENDANCE'] }, { isSetupPending: false, modules: ['ATTENDANCE'], hasAttendance: true }],
    ['an EMPLOYEE whose organization has the module withdrawn', { role: 'EMPLOYEE', orgUnitId: 'unit-sales', organization: { setupComplete: true }, modules: [] }, { isSetupPending: false, modules: [], hasAttendance: false }],
    ['the platform identity: no organization, never "setup pending", not an organization with modules', { role: 'SUPER_ADMIN', orgUnitId: null, organization: null, modules: [] }, { organization: null, isSetupPending: false, isPlatformAdmin: true, hasAttendance: false }],
  ])('%s', async (_name, session, expected) => {
    mountProbe(session)
    await screen.findByTestId('state')
    expect(stateOf()).toMatchObject(expected)
    expect(stateOf().hasOther).toBe(false) // a module nobody has is never available
  })

  test('a session stored before the organization state existed has none of it: no organization, no modules, not "setup pending"', async () => {
    sessionStore.clear()
    queryClient.clear()
    const api = createFakeApi()
    signIn({ role: 'ADMIN', orgUnitId: null })
    const { organization: _o, modules: _m, ...legacy } = sessionStore.get().user
    sessionStore.set({ token: 'test-token', user: legacy })
    api.get('/auth/me', () => ({ user: { id: legacy.id, role: 'ADMIN', orgUnitId: null, isActive: true, mustChangePassword: false } })) // an answer without the new fields
    render(<Providers><Probe onRefreshed={() => {}} /></Providers>)
    await screen.findByTestId('state')
    expect(stateOf()).toMatchObject({ organization: null, isSetupPending: false, modules: [], hasAttendance: false })
  })
})

describe('refreshSession', () => {
  test('two calls at once share ONE request, and both get the same user', async () => {
    const results = []
    const { api } = mountProbe({ role: 'ADMIN', orgUnitId: null, organization: { setupComplete: false }, modules: [] }, null, (pair) => results.push(pair))
    await screen.findByTestId('state')
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(1)) // the start of the app
    expect(stateOf().isSetupPending).toBe(true)

    await userEvent.setup().click(screen.getByRole('button', { name: /refresh twice/i }))
    await waitFor(() => expect(results).toHaveLength(1))
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2) // not 3
    expect(results[0][0]).toBe(results[0][1])
  })

  test('the answer replaces what the session knows about the organization, in memory and in the stored session', async () => {
    let answer = { organization: { setupComplete: false }, modules: [] }
    const { user } = mountProbe({ role: 'ADMIN', orgUnitId: null, organization: { setupComplete: false }, modules: [] }, () => meOf({ id: 'user-me', role: 'ADMIN', orgUnitId: null }, answer))
    await screen.findByTestId('state')
    expect(stateOf().isSetupPending).toBe(true)

    answer = { organization: { setupComplete: true }, modules: ['ATTENDANCE'] }
    await userEvent.setup().click(screen.getByRole('button', { name: /refresh twice/i }))
    await waitFor(() => expect(stateOf()).toMatchObject({ isSetupPending: false, modules: ['ATTENDANCE'], hasAttendance: true }))
    expect(sessionStore.get().user).toMatchObject({ id: user.id, name: user.name, organization: { setupComplete: true }, modules: ['ATTENDANCE'] }) // the rest of the user is kept
  })

  test('a refusal asks again once the state changed in between, by whatever route: the guard does not outlive the state it was made for (withdrawn, granted again in another tab, withdrawn again)', async () => {
    let modules = ['ATTENDANCE']
    const { api } = mountProbe({ role: 'EMPLOYEE', orgUnitId: 'unit-sales', organization: { setupComplete: true }, modules }, () =>
      meOf({ id: 'user-me', role: 'EMPLOYEE', orgUnitId: 'unit-sales' }, { organization: { setupComplete: true }, modules }),
    )
    api.get('/attendance/me', () => refusal('MODULE_NOT_AVAILABLE'))
    await screen.findByTestId('state')
    const refused = () => http.get('/attendance/me').catch(() => {})

    modules = [] // the platform administrator withdraws the module
    await act(refused)
    await waitFor(() => expect(stateOf().modules).toEqual([]))
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2)

    // granted again, and ANOTHER TAB refreshed its session: this tab learns it from the stored session, not from a read of its own
    modules = ['ATTENDANCE']
    sessionStore.patchUser({ modules: ['ATTENDANCE'] })
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: sessionStore.KEY }))
    })
    await waitFor(() => expect(stateOf().modules).toEqual(['ATTENDANCE']))
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2) // still the start of the app and the one re-read: nothing asked for the change

    modules = [] // withdrawn again: the same refusal under the state it first met must read the session again
    await act(refused)
    await waitFor(() => expect(stateOf().modules).toEqual([]))
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(3)
  })

  test('an answer that arrives after somebody ELSE signed in is dropped: it is never merged into the new session', async () => {
    let release
    let calls = 0
    const results = []
    mountProbe({ role: 'ADMIN', orgUnitId: null, organization: { setupComplete: true }, modules: ['ATTENDANCE'] }, () => {
      calls += 1
      if (calls === 1) return meOf({ id: 'user-me', role: 'ADMIN', orgUnitId: null }, { organization: { setupComplete: true }, modules: ['ATTENDANCE'] }) // the start of the app
      return new Promise((resolve) => (release = () => resolve(meOf({ id: 'user-me', role: 'ADMIN', orgUnitId: null }, { organization: { setupComplete: false }, modules: [] }))))
    }, (pair) => results.push(pair))
    await screen.findByTestId('state')

    await userEvent.setup().click(screen.getByRole('button', { name: /refresh twice/i }))
    await waitFor(() => expect(release).toBeTypeOf('function')) // the re-read is in flight...
    const other = makeUser({ id: 'user-other', role: 'EMPLOYEE', orgUnitId: 'unit-1', organization: { setupComplete: true }, modules: ['ATTENDANCE'] })
    sessionStore.set({ token: 'other-token', user: other }) // ...and another person signs in
    release()

    await waitFor(() => expect(results).toHaveLength(1))
    expect(results[0]).toEqual([null, null])
    expect(sessionStore.get().user).toMatchObject({ id: 'user-other', role: 'EMPLOYEE', organization: { setupComplete: true }, modules: ['ATTENDANCE'] })
  })
})

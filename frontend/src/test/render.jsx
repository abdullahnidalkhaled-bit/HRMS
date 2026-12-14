import { QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { toast } from 'sonner'
import { RouterProvider, createMemoryRouter } from 'react-router-dom'
import '@/lib/i18n'
import { routes } from '@/App'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AuthProvider } from '@/contexts/AuthContext'
import { LocaleProvider } from '@/contexts/LocaleContext'
import { ThemeProvider } from '@/contexts/ThemeContext'
import { queryClient } from '@/lib/queryClient'
import { sessionStore } from '@/lib/session'
import { createFakeApi, fail, makeUser } from './fakeApi'

/** The providers of src/main.jsx around any element (for components rendered on their own). */
export function Providers({ children, router }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <LocaleProvider>
          <TooltipProvider delayDuration={0}>
            <AuthProvider>{router ? <RouterProvider router={router} /> : children}</AuthProvider>
            <Toaster />
          </TooltipProvider>
        </LocaleProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
}

// The platform identity (SUPER_ADMIN) has no operational access of any kind: the backend answers every one of these routes 403 whatever the request. The fake backend
// does the same (registered ahead of a test's own handlers), so a screen that still reaches for one fails loudly, and `operationalCalls(api)` says whether it even tried.
const OPERATIONAL_ROUTES = [
  ['GET', '/org-units/tree'],
  ['GET', '/org-units/:id'],
  ['GET', '/org-units/:id/managers'],
  ['POST', '/org-units'],
  ['PATCH', '/org-units/:id'],
  ['DELETE', '/org-units/:id'],
  ['GET', '/attendance'],
  ['GET', '/attendance/me'],
  ['POST', '/attendance/check-in'],
  ['POST', '/attendance/check-out'],
  ['PATCH', '/attendance/:id'],
  ['PUT', '/managers/:id/assignment'],
  ['GET', '/managers/:id/assignments'],
  ['POST', '/users/:id/transfer'],
  ['GET', '/users/:id/transfers'],
]
const OPERATIONAL_PATH = /^\/(org-units|attendance|managers)(\/|$)|^\/users\/[^/]+\/transfers?$/

/** The requests a fake backend has received on operational routes (units, attendance, manager assignments, transfers): none for the platform identity. */
export const operationalCalls = (api) => api.calls.filter((call) => OPERATIONAL_PATH.test(call.path))

/**
 * What GET /auth/me says about the user's ORGANIZATION: the platform identity (SUPER_ADMIN) belongs to none and has no modules; everybody else belongs to a completed
 * Organization with the Attendance module. A test passes `organization` / `modules` in the session to say otherwise (a pending setup, a withdrawn module).
 */
const organizationState = (role) => (role === 'SUPER_ADMIN' ? { organization: null, modules: [] } : { organization: { setupComplete: true }, modules: ['ATTENDANCE'] })

/** A signed-in user of the given role, the way the app keeps the session (token + the user of the login answer merged with /auth/me). */
export function signIn(overrides = {}) {
  const base = makeUser({ id: 'user-me', name: 'Me Myself', email: 'me@example.com', role: 'EMPLOYEE', orgUnitId: 'unit-1', ...overrides })
  const user = { ...organizationState(base.role), ...base } // `base` carries the test's own organization / modules when it passed them
  sessionStore.set({ token: 'test-token', user })
  return user
}

/**
 * Mounts the REAL routes (src/App.jsx) at `route`. The fake backend answers every request; `session` signs a user in first
 * (omit it for an anonymous visit). The /auth/me answer is derived from the session user unless a test registered its own.
 */
export function renderApp({ route = '/', session, api = createFakeApi() } = {}) {
  sessionStore.clear()
  queryClient.clear()
  toast.dismiss() // sonner keeps its toasts in a module-level store: a test sees only its own
  const user = session ? signIn(session) : null
  if (user?.role === 'SUPER_ADMIN') {
    for (const [method, pattern] of OPERATIONAL_ROUTES) api.on(method, pattern, () => fail(403, 'FORBIDDEN', 'Forbidden'))
  }
  if (user) {
    api.fallback('GET', '/auth/me', () => ({
      user: {
        id: user.id,
        role: user.role,
        orgUnitId: user.orgUnitId,
        isActive: user.isActive,
        mustChangePassword: user.mustChangePassword,
        organization: user.organization,
        modules: user.modules,
      },
    }))
  }
  const router = createMemoryRouter(routes, { initialEntries: [route] })
  const view = render(<Providers router={router} />)
  return { ...view, api, router, user }
}

/** Renders one element inside the providers (a memory router is provided by the caller when the element needs one). */
export function renderWithProviders(ui) {
  sessionStore.clear()
  queryClient.clear()
  toast.dismiss()
  return render(<Providers>{ui}</Providers>)
}

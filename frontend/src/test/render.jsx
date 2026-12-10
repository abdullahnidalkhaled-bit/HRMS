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
import { createFakeApi, makeUser } from './fakeApi'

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

/** A signed-in user of the given role, the way the app keeps the session (token + the user of the login answer). */
export function signIn(overrides = {}) {
  const user = makeUser({ id: 'user-me', name: 'Me Myself', email: 'me@example.com', role: 'EMPLOYEE', orgUnitId: 'unit-1', ...overrides })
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
  if (user) {
    api.fallback('GET', '/auth/me', () => ({
      user: { id: user.id, role: user.role, orgUnitId: user.orgUnitId, isActive: user.isActive, mustChangePassword: user.mustChangePassword },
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

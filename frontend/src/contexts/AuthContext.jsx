import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { queryClient } from '@/lib/queryClient'
import { getTokenExpiry, sessionStore } from '@/lib/session'
import { registerAuthHandlers } from '@/services/apiClient'
import * as authService from '@/services/auth.service'

// Authentication state for the whole app.
//
// How the backend authenticates (src/modules/auth, src/middlewares/authenticate.js):
//  - POST /auth/login returns ONE JWT. There is no refresh token: when it expires (TOKEN_TTL_SECONDS) or is revoked the
//    user signs in again. Revocation happens on logout, password change/reset, role change and deactivation.
//  - Every request re-loads the user, so a 401 at any time means "this session is over".
//  - While `mustChangePassword` is true (an administrator chose the password) only GET /auth/me, POST /auth/logout and
//    PATCH /users/<own id> work; everything else answers 403 PASSWORD_CHANGE_REQUIRED.
const AuthContext = createContext(null)

const initialState = () =>
  sessionStore.getToken()
    ? { status: 'loading', user: sessionStore.get()?.user ?? null, bootError: null, endedReason: null }
    : { status: 'unauthenticated', user: null, bootError: null, endedReason: null }

export function AuthProvider({ children }) {
  const [state, setState] = useState(initialState)
  const token = state.status === 'authenticated' ? sessionStore.getToken() : null

  const endSession = useCallback((reason = 'logout') => {
    sessionStore.clear()
    queryClient.clear()
    setState({ status: 'unauthenticated', user: null, bootError: null, endedReason: reason })
  }, [])

  // ---- restore the session after a reload ---------------------------------------------------------------------
  const restore = useCallback(async () => {
    setState((s) => ({ ...s, status: 'loading', bootError: null }))
    try {
      const me = await authService.me()
      const user = { ...sessionStore.get()?.user, ...me }
      sessionStore.patchUser(user)
      setState({ status: 'authenticated', user, bootError: null, endedReason: null })
    } catch (error) {
      if (error.status === 401) endSession('expired')
      else setState((s) => ({ ...s, status: 'loading', bootError: error }))
    }
  }, [endSession])

  const booted = useRef(false)
  useEffect(() => {
    if (booted.current || state.status !== 'loading') return
    booted.current = true
    restore()
  }, [restore, state.status])

  // ---- the API client reports a dead session / a forced password change --------------------------------------------
  useEffect(() => {
    registerAuthHandlers({
      onUnauthorized: () => endSession('expired'),
      onPasswordChangeRequired: () => {
        const next = sessionStore.patchUser({ mustChangePassword: true })
        if (next) setState((s) => ({ ...s, user: next.user }))
      },
    })
    return () => registerAuthHandlers({})
  }, [endSession])

  // ---- sign out when the token's own expiry passes (the backend would answer 401 anyway) ----------------------------
  useEffect(() => {
    if (!token) return undefined
    const expiresAt = getTokenExpiry(token)
    if (!expiresAt) return undefined
    const wait = Math.min(Math.max(expiresAt - Date.now(), 0), 2 ** 31 - 1)
    const timer = setTimeout(() => endSession('expired'), wait)
    return () => clearTimeout(timer)
  }, [token, endSession])

  // ---- another tab signed in / out ------------------------------------------------------------------------------------
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key !== sessionStore.KEY && event.key !== null) return
      sessionStore.invalidate()
      const session = sessionStore.get()
      if (!session) {
        queryClient.clear()
        setState({ status: 'unauthenticated', user: null, bootError: null, endedReason: 'logout' })
      } else {
        setState((s) => ({ ...s, status: 'authenticated', user: session.user }))
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // ---- actions ---------------------------------------------------------------------------------------------------------
  const login = useCallback(async (credentials) => {
    sessionStore.clear()
    const { token: accessToken, user } = await authService.login(credentials)
    sessionStore.set({ token: accessToken, user })

    // The login answer has no organizational unit; /me does. Not fatal if it fails: the page loads will report it.
    let full = user
    try {
      full = { ...user, ...(await authService.me()) }
      sessionStore.patchUser(full)
    } catch {
      /* keep the login answer */
    }

    queryClient.clear()
    setState({ status: 'authenticated', user: full, bootError: null, endedReason: null })
    return full
  }, [])

  const logout = useCallback(async () => {
    try {
      await authService.logout() // revokes every token of the user on the server
    } catch {
      /* the session is ended locally either way */
    }
    endSession('logout')
  }, [endSession])

  const updateUser = useCallback((patch) => {
    const next = sessionStore.patchUser(patch)
    if (next) setState((s) => ({ ...s, user: next.user }))
  }, [])

  const value = useMemo(
    () => ({
      status: state.status,
      user: state.user,
      bootError: state.bootError,
      endedReason: state.endedReason,
      isAuthenticated: state.status === 'authenticated',
      isLoading: state.status === 'loading',
      login,
      logout,
      endSession,
      updateUser,
      retry: restore,
    }),
    [state, login, logout, endSession, updateUser, restore],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>')
  return context
}

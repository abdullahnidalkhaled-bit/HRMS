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
//  - GET /auth/me also says what the user's ORGANIZATION allows, and the session keeps it deliberately (the user object below is login's answer merged with /me):
//      organization  { setupComplete } for somebody who belongs to an Organization (false: its first unit does not exist yet and nothing but creating it works),
//                    null for the platform identity (SUPER_ADMIN)
//      modules       the codes of the OPTIONAL modules effectively available to the Organization (entitled AND activated), [] for the platform identity
//    Both can change while the app is open, so refreshSession() re-reads them.
const AuthContext = createContext(null)

// The part of the session that decides what the user sees: the organization's state (setup, modules) and the user's own unit, which an administrator can change while the
// app is open (a transfer, an assignment): the lists and the scope of everything cached were computed for the old unit. When it differs between two answers of /auth/me
// everything cached under the old state is stale.
const stateSignature = (user) => JSON.stringify([user?.organization?.setupComplete ?? null, [...(user?.modules ?? [])].sort(), user?.orgUnitId ?? null])

// A tab that comes back into view re-reads the session, but not more often than this (switching tabs back and forth must not become a request each time).
const VISIBLE_REFRESH_MIN_MS = 60_000

const initialState = () =>
  sessionStore.getToken()
    ? { status: 'loading', user: sessionStore.get()?.user ?? null, bootError: null, endedReason: null }
    : { status: 'unauthenticated', user: null, bootError: null, endedReason: null }

export function AuthProvider({ children }) {
  const [state, setState] = useState(initialState)
  const token = state.status === 'authenticated' ? sessionStore.getToken() : null
  const refreshing = useRef(null) // the /auth/me request in flight: one at a time
  const lastStaleKey = useRef(null) // the refusal + session state a refresh was last started for (or just ended with): the same pair never starts a second one
  const staleCode = useRef(null) // the refusal that started the refresh in flight, when one did

  const endSession = useCallback((reason = 'logout') => {
    sessionStore.clear()
    queryClient.clear()
    lastStaleKey.current = null
    staleCode.current = null
    setState({ status: 'unauthenticated', user: null, bootError: null, endedReason: reason })
  }, [])

  // Re-reads GET /auth/me into the session (and its storage). When the organization's setup state or its modules changed, whatever is cached was loaded under the old
  // state: inactive queries are dropped and the active ones reload, so no screen keeps data the new state would not show. Resolves with the user, or null when the
  // session ended (or was replaced by another sign-in) meanwhile: an answer for one identity is never merged into another's session. A second call while one is running
  // shares it.
  const refreshSession = useCallback(() => {
    if (refreshing.current) return refreshing.current
    const request = (async () => {
      const tokenAtStart = sessionStore.getToken()
      const before = sessionStore.get()?.user
      const me = await authService.me()
      if (!tokenAtStart || sessionStore.getToken() !== tokenAtStart) return null
      const user = { ...sessionStore.get().user, ...me }
      sessionStore.patchUser(user)
      setState((s) => (s.status === 'authenticated' ? { ...s, user } : s))
      // The session now says what the backend says, so a refusal of the SAME kind under this state is genuine and is not re-read (this is set before the cache is
      // invalidated: the reloads that follow may be refused again at once). Without a refusal behind this refresh, everything may ask again.
      lastStaleKey.current = staleCode.current ? `${staleCode.current}|${stateSignature(user)}` : null
      if (stateSignature(before) !== stateSignature(user)) {
        queryClient.removeQueries({ type: 'inactive' })
        queryClient.invalidateQueries()
      }
      return user
    })().finally(() => {
      refreshing.current = null
      staleCode.current = null
    })
    refreshing.current = request
    return request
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
      // The backend refused something because of the organization's state (module not available, setup pending): the session may be stale, so it is re-read - once per
      // refusal and session state. If the answer is the same state, asking again would only loop.
      onSessionStale: (apiError) => {
        const key = `${apiError.code}|${stateSignature(sessionStore.get()?.user)}`
        if (key === lastStaleKey.current) return
        lastStaleKey.current = key
        staleCode.current = apiError.code
        refreshSession().catch(() => {
          lastStaleKey.current = null // a failed read (a 401 has already ended the session) must not block the next one; the state stays as it is
        })
      },
    })
    return () => registerAuthHandlers({})
  }, [endSession, refreshSession])

  // ---- sign out when the token's own expiry passes (the backend would answer 401 anyway) ----------------------------
  useEffect(() => {
    if (!token) return undefined
    const expiresAt = getTokenExpiry(token)
    if (!expiresAt) return undefined
    const wait = Math.min(Math.max(expiresAt - Date.now(), 0), 2 ** 31 - 1)
    const timer = setTimeout(() => endSession('expired'), wait)
    return () => clearTimeout(timer)
  }, [token, endSession])

  // ---- the tab comes back into view: what an administrator changed meanwhile (the user's unit, the organization's modules) is read again -----------------------------
  const visibleRefreshAt = useRef(0)
  useEffect(() => {
    if (state.status !== 'authenticated') return undefined
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - visibleRefreshAt.current < VISIBLE_REFRESH_MIN_MS) return
      visibleRefreshAt.current = now
      refreshSession().catch(() => {
        /* a failed read changes nothing: the next time the tab is shown asks again (a 401 has already ended the session) */
      })
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [state.status, refreshSession])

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
    lastStaleKey.current = null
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
      refreshSession,
      retry: restore,
    }),
    [state, login, logout, endSession, updateUser, refreshSession, restore],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>')
  return context
}

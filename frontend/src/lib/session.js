// The session lives in localStorage so it survives reloads and is shared between tabs (logging out in one tab logs out
// all of them, see AuthContext). The backend issues ONE access token (a JWT, no refresh token): when it expires or is
// revoked the user signs in again.
//
// localStorage can throw (private windows, blocked site data): every access is guarded and the app still works for the
// current page load through the in-memory copy.
const KEY = 'hrms.session'

let memory

function read() {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export const sessionStore = {
  get() {
    if (memory === undefined) memory = read()
    return memory
  },
  getToken() {
    return this.get()?.token ?? null
  },
  set(session) {
    memory = session
    try {
      localStorage.setItem(KEY, JSON.stringify(session))
    } catch {
      /* keep the in-memory copy */
    }
  },
  patchUser(patch) {
    const current = this.get()
    if (!current) return null
    const next = { ...current, user: { ...current.user, ...patch } }
    this.set(next)
    return next
  },
  clear() {
    memory = null
    try {
      localStorage.removeItem(KEY)
    } catch {
      /* ignore */
    }
  },
  /** Called when another tab changed the stored session. */
  invalidate() {
    memory = undefined
  },
  KEY,
}

/** Expiry (ms since epoch) of a JWT, read from its `exp` claim. The signature is NOT checked: the backend does that. */
export function getTokenExpiry(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const json = decodeURIComponent(
      atob(payload)
        .split('')
        .map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
        .join(''),
    )
    const { exp } = JSON.parse(json)
    return typeof exp === 'number' ? exp * 1000 : null
  } catch {
    return null
  }
}

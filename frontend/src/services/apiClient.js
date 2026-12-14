import axios from 'axios'
import { sessionStore } from '@/lib/session'

// Base URL of the API. Default is same-origin `/api` (forwarded to the backend by Vite in development).
export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/+$/, '')

/**
 * The one error type the UI deals with. The backend always answers errors as
 *   { error: { code, message, details?, requestId } }
 * (see src/middlewares/errorHandler.js); network failures and non-JSON gateway errors are mapped to codes of our own.
 */
export class ApiError extends Error {
  constructor({ status = 0, code = 'UNKNOWN', message = 'Unexpected error', details, requestId, retryAfter } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    this.requestId = requestId
    this.retryAfter = retryAfter
  }
}

export function toApiError(error) {
  if (error instanceof ApiError) return error

  if (axios.isCancel(error)) return new ApiError({ code: 'CANCELED', message: 'Request canceled' })

  const response = error?.response
  if (!response) {
    const timedOut = error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT'
    return new ApiError({
      code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: timedOut ? 'The request timed out' : 'The server cannot be reached',
    })
  }

  const body = response.data?.error
  const retryAfter = Number.parseInt(response.headers?.['retry-after'], 10)
  const status = response.status

  if (body && typeof body === 'object') {
    return new ApiError({
      status,
      code: body.code ?? `HTTP_${status}`,
      message: body.message ?? 'Request failed',
      details: body.details,
      requestId: body.requestId ?? response.headers?.['x-request-id'],
      retryAfter: Number.isFinite(retryAfter) ? retryAfter : undefined,
    })
  }

  // No JSON error body: typically the dev proxy / a gateway answering because the backend is down.
  const gateway = status === 502 || status === 503 || status === 504
  return new ApiError({
    status,
    code: gateway ? 'SERVICE_UNAVAILABLE' : `HTTP_${status}`,
    message: gateway ? 'The server is temporarily unavailable' : 'Request failed',
  })
}

export const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 20_000,
  headers: { Accept: 'application/json' },
})

// ---- hooks the AuthProvider registers (kept out of this module so it has no React dependency) --------------------
const handlers = { unauthorized: null, passwordChangeRequired: null, sessionStale: null }

export function registerAuthHandlers({ onUnauthorized, onPasswordChangeRequired, onSessionStale }) {
  handlers.unauthorized = onUnauthorized ?? null
  handlers.passwordChangeRequired = onPasswordChangeRequired ?? null
  handlers.sessionStale = onSessionStale ?? null
}

// What the session says about the organization (its setup, its modules) comes from GET /auth/me and can go stale while the app is open: an administrator of the platform
// activates or withdraws a module, or the organization's first unit is created. These two refusals mean exactly that, so the AuthProvider re-reads the session.
const SESSION_STATE_CODES = new Set(['MODULE_NOT_AVAILABLE', 'ORGANIZATION_SETUP_REQUIRED'])

api.interceptors.request.use((config) => {
  const token = sessionStore.getToken()
  if (token && !config.anonymous) config.headers.Authorization = `Bearer ${token}`
  return config
})

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const apiError = toApiError(error)

    // 401 = the token is missing, invalid, expired or revoked (logout, password change, role change, deactivation).
    // Requests flagged `anonymous` (login, password recovery) answer 401 for other reasons and must not end a session.
    if (apiError.status === 401 && !error.config?.anonymous && sessionStore.getToken()) {
      handlers.unauthorized?.(apiError)
    }
    if (apiError.code === 'PASSWORD_CHANGE_REQUIRED') handlers.passwordChangeRequired?.(apiError)
    if (SESSION_STATE_CODES.has(apiError.code) && !error.config?.anonymous && sessionStore.getToken()) handlers.sessionStale?.(apiError)

    return Promise.reject(apiError)
  },
)

/** Drops empty filter values so they are not sent (the backend validates `isActive`, `role`... strictly). */
export function cleanParams(params = {}) {
  return Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== '' && value !== 'all'),
  )
}

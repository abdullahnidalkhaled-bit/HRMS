import i18n from '@/lib/i18n'
import { ApiError } from '@/services/apiClient'

function formatWait(seconds) {
  if (!seconds) return ''
  if (seconds < 90) return i18n.t('common.seconds', { count: seconds })
  return i18n.t('common.minutes', { count: Math.ceil(seconds / 60) })
}

/**
 * A user-facing, translated message for any error thrown by the API layer.
 * The backend's `code` is the stable identifier (its `message` is English and may change), so the text is looked up by
 * code first, then by HTTP status; the server's own message is only the last resort.
 */
export function getErrorMessage(error) {
  if (!(error instanceof ApiError)) return i18n.t('errors.UNKNOWN')

  const params = {
    wait: formatWait(error.retryAfter),
    ...(error.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : {}),
  }

  // `<CODE>_wait` is the wording that includes how long to wait (when the backend sent Retry-After).
  const candidates = [
    error.retryAfter ? `errors.${error.code}_wait` : null,
    `errors.${error.code}`,
    `errors.status_${error.status}`,
  ].filter(Boolean)
  for (const key of candidates) {
    if (i18n.exists(key)) return i18n.t(key, params)
  }
  return error.message || i18n.t('errors.UNKNOWN')
}

// A 403 that is not a plain "your role may not do this" has a meaning of its own, and a page must say THAT: the organization is still in setup, the module is not
// available to it, or the user has to choose a new password first.
export const isModuleUnavailable = (error) => error instanceof ApiError && error.status === 403 && error.code === 'MODULE_NOT_AVAILABLE'
export const isSetupRequired = (error) => error instanceof ApiError && error.status === 403 && error.code === 'ORGANIZATION_SETUP_REQUIRED'
export const isForbidden = (error) =>
  error instanceof ApiError && error.status === 403 && error.code !== 'PASSWORD_CHANGE_REQUIRED' && !isModuleUnavailable(error) && !isSetupRequired(error)
export const isNotFound = (error) => error instanceof ApiError && error.status === 404
export const isNetworkError = (error) =>
  error instanceof ApiError && ['NETWORK_ERROR', 'TIMEOUT', 'SERVICE_UNAVAILABLE'].includes(error.code)

/** 403 / 404 (and the two specific 403s above): "you may not (or can no longer) see this". */
export const isAccessError = (error) => isForbidden(error) || isNotFound(error) || isModuleUnavailable(error) || isSetupRequired(error)

/**
 * Should a failed query replace what is on screen? Normally data that is already loaded stays visible beside a failed refresh. But an
 * access error (403 / 404) means the backend now refuses it: whatever was loaded before must not stay on screen.
 */
export const showsQueryError = (query) => query.isError && (!query.data || isAccessError(query.error))

/**
 * Puts the backend's field-level validation errors (400 VALIDATION_ERROR, details: [{ field, message }]) on the matching
 * form fields. Returns true when at least one field was marked. Frontend validation mirrors the backend rules, so this is
 * the safety net for rules that only the server can check.
 */
export function applyServerFieldErrors(error, setError, fields) {
  if (!(error instanceof ApiError) || error.code !== 'VALIDATION_ERROR' || !Array.isArray(error.details)) return false
  let applied = false
  for (const { field, message } of error.details) {
    if (fields.includes(field)) {
      setError(field, { type: 'server', message })
      applied = true
    }
  }
  return applied
}

import { COMPANY_TIMEZONE } from './dates'

// Arabic text with Western digits (0-9): numbers, dates and times read the same in both languages and match the
// numbers typed into inputs and printed by the backend.
const LOCALES = { en: 'en-US', ar: 'ar-u-nu-latn' }

export const intlLocale = (lang) => LOCALES[String(lang).slice(0, 2)] ?? LOCALES.en

export function formatNumber(value, lang, options) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—'
  return new Intl.NumberFormat(intlLocale(lang), options).format(value)
}

const asDate = (value) => (value instanceof Date ? value : new Date(value))

// `timeZone` is the zone of the record being shown (sessionZone(session)); without one, the configured business zone.
/** An instant, shown in a time zone. */
export function formatDateTime(value, lang, timeZone = COMPANY_TIMEZONE) {
  if (!value) return '—'
  return new Intl.DateTimeFormat(intlLocale(lang), {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(asDate(value))
}

export function formatTime(value, lang, timeZone = COMPANY_TIMEZONE) {
  if (!value) return '—'
  return new Intl.DateTimeFormat(intlLocale(lang), {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
  }).format(asDate(value))
}

export function formatDate(value, lang, options = { year: 'numeric', month: 'short', day: 'numeric' }, timeZone = COMPANY_TIMEZONE) {
  if (!value) return '—'
  return new Intl.DateTimeFormat(intlLocale(lang), { timeZone, ...options }).format(asDate(value))
}

/** A calendar day (YYYY-MM-DD) with no time zone shift. */
export function formatYmd(ymd, lang, options = { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }) {
  if (!ymd) return '—'
  const [y, m, d] = ymd.split('-').map(Number)
  return new Intl.DateTimeFormat(intlLocale(lang), { timeZone: 'UTC', ...options }).format(new Date(Date.UTC(y, m - 1, d)))
}

/** 27_120_000 ms -> "7h 32m" (localised by the `common.duration*` strings). */
export function formatDuration(ms, t, lang) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—'
  if (ms > 0 && ms < 60_000) return t('common.lessThanMinute')
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const h = formatNumber(hours, lang)
  const m = formatNumber(minutes, lang)
  if (hours === 0) return t('common.durationMinutes', { m })
  return t('common.duration', { h, m })
}

/** Elapsed time of a running session: "03:41:09". */
export function formatClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`
}

export function initials(name = '') {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  const first = Array.from(parts[0])[0]
  const last = parts.length > 1 ? Array.from(parts[parts.length - 1])[0] : ''
  return `${first}${last}`.toUpperCase()
}

/** Milliseconds a session lasted (null while it is still open). */
export const sessionDuration = (session) =>
  session.checkOutAt ? new Date(session.checkOutAt).getTime() - new Date(session.checkInAt).getTime() : null

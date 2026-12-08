// Date helpers that work in the COMPANY time zone.
//
// The backend assigns every attendance session to a calendar day (`workDate`) in COMPANY_TIMEZONE, never in the time zone
// of the server or of the browser. To agree with it, "today", the time of day shown for an instant, and the check-out typed
// in the correction dialog are all interpreted in the same zone (VITE_COMPANY_TIMEZONE, default UTC like the backend).
const configured = import.meta.env.VITE_COMPANY_TIMEZONE?.trim()

function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export const COMPANY_TIMEZONE = configured && validZone(configured) ? configured : 'UTC'

const pad = (n) => String(n).padStart(2, '0')

function partsInZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date)
  const get = (type) => Number(parts.find((p) => p.type === type).value)
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') }
}

/** The calendar day (YYYY-MM-DD) an instant falls on in the given zone. */
export function ymdInZone(date, timeZone = COMPANY_TIMEZONE) {
  const p = partsInZone(date, timeZone)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`
}

export const todayYmd = () => ymdInZone(new Date())

/** Adds days to a YYYY-MM-DD string (calendar arithmetic, no time zone involved). */
export function addDays(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d + days))
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

export const startOfMonth = (ymd) => `${ymd.slice(0, 8)}01`

export function isValidYmd(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
}

/** Every day from `from` to `to` inclusive. */
export function eachDay(from, to) {
  const days = []
  for (let day = from; day <= to && days.length < 400; day = addDays(day, 1)) days.push(day)
  return days
}

/** The workDate of a session as YYYY-MM-DD (the API serializes the date column as an ISO midnight). */
export const workDateOf = (session) => String(session.workDate).slice(0, 10)

// Offset (ms) of a zone from UTC at a given instant.
function zoneOffset(date, timeZone) {
  const p = partsInZone(date, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

/** "2026-12-08T17:30" typed as wall-clock time in the company zone -> the instant it denotes (a Date). */
export function zonedInputToDate(value, timeZone = COMPANY_TIMEZONE) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value ?? '')
  if (!m) return null
  const [, y, mo, d, h, mi] = m.map(Number)
  const wall = Date.UTC(y, mo - 1, d, h, mi)
  const first = wall - zoneOffset(new Date(wall), timeZone)
  // the offset may differ at the new instant (daylight saving boundary): settle on it once
  return new Date(wall - zoneOffset(new Date(first), timeZone))
}

/** An instant -> "YYYY-MM-DDTHH:mm" in the company zone (the value of a datetime-local input). */
export function dateToZonedInput(date, timeZone = COMPANY_TIMEZONE) {
  const p = partsInZone(date, timeZone)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`
}

import { sessionDuration } from '@/utils/format'
import { workDateOf } from '@/utils/dates'

/**
 * Statistics computed from attendance records (the backend has no statistics endpoint).
 * Only CLOSED sessions add worked time: an open session has no end yet.
 */
export function summarizeSessions(sessions) {
  const days = new Set()
  let totalMs = 0
  let open = 0
  let autoClosed = 0
  let corrected = 0

  for (const session of sessions) {
    days.add(workDateOf(session))
    const duration = sessionDuration(session)
    if (duration === null) open += 1
    else totalMs += duration
    if (session.autoClosed) autoClosed += 1
    if (session.correctedAt) corrected += 1
  }

  return {
    sessions: sessions.length,
    totalMs,
    days: days.size,
    averageMs: days.size ? totalMs / days.size : 0,
    open,
    autoClosed,
    corrected,
  }
}

/** Worked hours per work day, for the given list of days (YYYY-MM-DD). */
export function hoursPerDay(sessions, days) {
  const byDay = new Map(days.map((day) => [day, 0]))
  for (const session of sessions) {
    const day = workDateOf(session)
    const duration = sessionDuration(session)
    if (duration !== null && byDay.has(day)) byDay.set(day, byDay.get(day) + duration)
  }
  return days.map((day) => ({ day, hours: Math.round((byDay.get(day) / 3_600_000) * 100) / 100 }))
}

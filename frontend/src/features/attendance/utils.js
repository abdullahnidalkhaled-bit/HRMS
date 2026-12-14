import { sessionDuration } from '@/utils/format'
import { isWorkDateToday, workDateOf } from '@/utils/dates'

/**
 * What the check-in card should offer, from the user's most recent session.
 *   'open'          a session without a check-out: offer check-out (a forgotten one is closed by the system at the check-out)
 *   'recordedToday' the last session is closed AND its work date is today: the backend allows ONE session per work date, even after a
 *                   check-out, so a second check-in would be refused (ALREADY_RECORDED_FOR_DATE). Do not offer it.
 *   'ready'         no session, or the last one belongs to an earlier day: offer check-in
 * This only decides what to OFFER. The backend decides: if the hint is wrong (the work date rolled over, the zone changed) the request
 * is answered 409 and the card says why.
 */
export function attendanceState(lastSession, now = new Date()) {
  if (!lastSession) return 'ready'
  if (!lastSession.checkOutAt) return 'open'
  return isWorkDateToday(lastSession, now) ? 'recordedToday' : 'ready'
}

/**
 * What a POST /attendance/check-out answer means. The answer depends on the ROLE and on what the backend decided:
 *   voided: true   the check-out came so soon after the check-in that the backend VOIDED that session (kept for audit, excluded from every list and total): there is no
 *                  open session afterwards and one retry is allowed. A MANAGER receives exactly `{ voided: true }` (no session fields at all); an EMPLOYEE also receives the
 *                  voided session, which must never be shown. This is NOT a completed check-out.
 *   otherwise      the session, closed (`voided: false`), possibly by the system when it had been forgotten (`autoClosed`).
 * `voided` is read FIRST and the session only for an ordinary answer, so a shape without session fields cannot break the caller.
 */
export function interpretCheckOut(response) {
  if (response?.voided === true) return { kind: 'voided' }
  return { kind: response?.autoClosed ? 'autoClosed' : 'closed', session: response }
}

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

/**
 * How to show the unit a session was RECORDED in (`session.orgUnitId`, the snapshot), given the units this user can see.
 *   { kind: 'unit', name }       a unit that is active and visible
 *   { kind: 'unavailable' }      a snapshot exists, but the unit is not an active unit this user can see (deactivated, or out of scope):
 *                                the backend exposes no name for it here, and none is invented
 *   { kind: 'unrecorded' }       the session has no snapshot (history): the unit was never recorded, and is NEVER replaced by the employee's
 *                                current unit
 */
export function recordedUnit(session, unitsById) {
  if (!session.orgUnitId) return { kind: 'unrecorded' }
  const unit = unitsById?.get(session.orgUnitId)
  return unit ? { kind: 'unit', name: unit.name, path: unit.path } : { kind: 'unavailable' }
}

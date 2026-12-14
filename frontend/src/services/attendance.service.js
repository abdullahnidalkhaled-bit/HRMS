import { api, cleanParams } from './apiClient'

// Attendance is an OPTIONAL module (ATTENDANCE): for an Organization that does not have it effectively available (entitled AND activated) EVERY route below answers
// 403 MODULE_NOT_AVAILABLE, historical reads included. The role is checked first, so a caller who may not use a route is told 403 FORBIDDEN, not about modules.
// The platform identity (SUPER_ADMIN) has no attendance of any kind: 403 on every route.

// A session = { id, userId, workDate, checkInAt, checkOutAt|null, autoClosed, correctedAt|null, orgUnitId|null, timeZoneSnapshot }
//   workDate: a calendar day in the zone `timeZoneSnapshot`, serialized as an ISO midnight ("2026-12-09T00:00:00.000Z"): use the first
//     10 characters, never `new Date(workDate)` in the browser's zone.
//   checkInAt / checkOutAt: UTC instants. Show them in `timeZoneSnapshot` (the zone the day was computed in).
//   orgUnitId: the unit the employee was in AT CHECK-IN (a snapshot that never changes). NULL for a session of the history: the unit was
//     never recorded and is never guessed. NOT the employee's current unit.
//   autoClosed: the system closed a forgotten session (check-in + 8 h); correctedAt: an administrator corrected the check-out.
//   A VOIDED session (a check-out within the accidental threshold, 10 s after the check-in, a backend setting) is kept by the backend for audit and is never in a list.

// POST /api/attendance/check-in (MANAGER, EMPLOYEE only; ADMIN and SUPER_ADMIN: 403) -> 201 session
//   409 ALREADY_CHECKED_IN { details: { checkInAt } } | ALREADY_RECORDED_FOR_DATE { details: { workDate: 'YYYY-MM-DD' } } (one session per
//   work date, even after a check-out; the ONE exception is the retry after a voided check-out) | CONFLICT { details: { retryable: true } };
//   403 FORBIDDEN (inactive account / unit / Organization, no unit) | MODULE_NOT_AVAILABLE
export const checkIn = () => api.post('/attendance/check-in').then((res) => res.data)

// POST /api/attendance/check-out -> a session, closed, with `voided: false` (a forgotten one comes back closed by the system: autoClosed true); 409 NOT_CHECKED_IN
//   When the check-out comes within the accidental threshold the backend VOIDS it, and the answer depends on the role:
//     EMPLOYEE -> the session + { voided: true, voidedAt, voidReason }
//     MANAGER  -> exactly { voided: true }: NO session fields (a manager never sees a voided session, their own included)
//   so a caller reads `voided` BEFORE anything else. After a void no session is open and the user may check in again once for that work date.
export const checkOut = () => api.post('/attendance/check-out').then((res) => res.data)

// GET /api/attendance/me  (MANAGER, EMPLOYEE) query: page, limit (<=100), from, to (YYYY-MM-DD, on workDate, inclusive) -> { data, meta } newest first
//   Voided sessions are never in the list (the `includeVoided` parameter exists but is not used by this application).
export const listMine = (params) => api.get('/attendance/me', { params: cleanParams(params) }).then((res) => res.data)

// GET /api/attendance  (ADMIN, MANAGER)  query: page, limit, from, to, userId, organizationId (accepted but never believed: it must be the caller's own, else 403;
//   the application does not send it)
//   -> { data: (session & { user: { id, name, orgUnitId } })[], meta }. `user.orgUnitId` is the employee's CURRENT unit, not the session's.
//   A MANAGER receives their own sessions + the sessions of EMPLOYEES RECORDED in their current subtree (never another manager's); a session without a recorded unit
//   is not theirs. An ADMIN receives the whole Organization's.
export const listTeam = (params) => api.get('/attendance', { params: cleanParams(params) }).then((res) => res.data)

// PATCH /api/attendance/:id (ADMIN only, in their Organization) body: { checkOutAt: ISO-8601 WITH offset, reason: 3-500 } -> session
//   (without `user`). Also how an administrator closes a session that is still open.
//   400 INVALID_ATTENDANCE_INTERVAL (before the check-in { checkInAt } | in the future | over the next session { nextCheckInAt }),
//   400 VALIDATION_ERROR "Nothing to update" (the same time again, unless the session was closed by the system), 404, 409 CONFLICT (changed by someone else),
//   409 ATTENDANCE_VOIDED (a voided session is final)
export const correct = (id, body) => api.patch(`/attendance/${id}`, body).then((res) => res.data)

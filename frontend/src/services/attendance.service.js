import { api, cleanParams } from './apiClient'

// A session = { id, userId, workDate, checkInAt, checkOutAt|null, autoClosed, correctedAt|null, orgUnitId|null, timeZoneSnapshot }
//   workDate: a calendar day in the zone `timeZoneSnapshot`, serialized as an ISO midnight ("2026-12-09T00:00:00.000Z"): use the first
//     10 characters, never `new Date(workDate)` in the browser's zone.
//   checkInAt / checkOutAt: UTC instants. Show them in `timeZoneSnapshot` (the zone the day was computed in).
//   orgUnitId: the unit the employee was in AT CHECK-IN (a snapshot that never changes). NULL for a session of the history: the unit was
//     never recorded and is never guessed. NOT the employee's current unit.
//   autoClosed: the system closed a forgotten session (check-in + 8 h); correctedAt: an administrator corrected the check-out.

// POST /api/attendance/check-in (MANAGER, EMPLOYEE only; ADMIN and SUPER_ADMIN: 403) -> 201 session
//   409 ALREADY_CHECKED_IN { details: { checkInAt } } | ALREADY_RECORDED_FOR_DATE { details: { workDate: 'YYYY-MM-DD' } } (one session per
//   work date, even after a check-out) | CONFLICT { details: { retryable: true } }; 403 FORBIDDEN (inactive account / unit / Organization, no unit)
export const checkIn = () => api.post('/attendance/check-in').then((res) => res.data)

// POST /api/attendance/check-out -> session (a forgotten one comes back closed by the system: autoClosed true); 409 NOT_CHECKED_IN
export const checkOut = () => api.post('/attendance/check-out').then((res) => res.data)

// GET /api/attendance/me  query: page, limit (<=100), from, to (YYYY-MM-DD, on workDate, inclusive) -> { data, meta } newest first
export const listMine = (params) => api.get('/attendance/me', { params: cleanParams(params) }).then((res) => res.data)

// GET /api/attendance  (SUPER_ADMIN, ADMIN, MANAGER)  query: page, limit, from, to, userId, organizationId (SUPER_ADMIN; anybody else must name their own)
//   -> { data: (session & { user: { id, name, orgUnitId } })[], meta }. `user.orgUnitId` is the employee's CURRENT unit, not the session's.
//   A MANAGER receives their own sessions + the sessions RECORDED in their current subtree; a session without a recorded unit is not theirs.
export const listTeam = (params) => api.get('/attendance', { params: cleanParams(params) }).then((res) => res.data)

// PATCH /api/attendance/:id (SUPER_ADMIN, ADMIN in their Organization) body: { checkOutAt: ISO-8601 WITH offset, reason: 3-500 } -> session
//   (without `user`). Also how an administrator closes a session that is still open.
//   400 INVALID_ATTENDANCE_INTERVAL (before the check-in { checkInAt } | in the future | over the next session { nextCheckInAt }),
//   400 VALIDATION_ERROR "Nothing to update" (the same time again, unless the session was closed by the system), 404, 409 CONFLICT (changed by someone else)
export const correct = (id, body) => api.patch(`/attendance/${id}`, body).then((res) => res.data)

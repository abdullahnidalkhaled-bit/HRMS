import { api, cleanParams } from './apiClient'

// A session: { id, userId, workDate, checkInAt, checkOutAt|null, autoClosed, correctedAt|null }
//   workDate is a calendar day in the COMPANY time zone (serialized as an ISO midnight, use the first 10 characters);
//   checkInAt / checkOutAt are UTC instants.

// POST /api/attendance/check-in -> 201 session; 409 ALREADY_CHECKED_IN { details: { checkInAt } }
export const checkIn = () => api.post('/attendance/check-in').then((res) => res.data)

// POST /api/attendance/check-out -> session; 409 NOT_CHECKED_IN
export const checkOut = () => api.post('/attendance/check-out').then((res) => res.data)

// GET /api/attendance/me  query: page, limit (<=100), from, to (YYYY-MM-DD, on workDate) -> { data, meta }
export const listMine = (params) => api.get('/attendance/me', { params: cleanParams(params) }).then((res) => res.data)

// GET /api/attendance  (ADMIN, MANAGER scoped)  query: page, limit, from, to, userId
//   -> { data: (session & { user: { id, name, orgUnitId } })[], meta }
export const listTeam = (params) => api.get('/attendance', { params: cleanParams(params) }).then((res) => res.data)

// PATCH /api/attendance/:id (ADMIN) body: { checkOutAt: ISO-8601 WITH offset, reason: 3..500 chars } -> session
//   400 INVALID_ATTENDANCE_INTERVAL, 409 CONFLICT (changed by someone else)
export const correct = (id, body) => api.patch(`/attendance/${id}`, body).then((res) => res.data)

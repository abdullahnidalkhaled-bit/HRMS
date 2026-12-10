import { api, cleanParams } from './apiClient'

// Employee transfers (POST /api/users/:id/transfer, GET /api/users/:id/transfers). The history is written by the database, in the same
// transaction as the unit change: the UI never creates, edits or fabricates a row.

// TransferRow = { id, userId, fromUnitId|null, toUnitId, effectiveAt, actorId|null, reason|null, createdAt,
//                 fromUnit: { id, name }|null, toUnit: { id, name }, organizationId? (SUPER_ADMIN only) }
//   `fromUnit` is null for the first placement of an employee. Names are the CURRENT names (a deactivated unit is still named).
//   `actorId` is only an id: there is no actor object. Employees that existed before Phase 4 have no baseline row.

// POST /api/users/:id/transfer  (SUPER_ADMIN, ADMIN) body: { orgUnitId, reason? (3-500 after trimming; omit it, '' is a 400) }
//   -> 200 { changed, userId, orgUnitId, transfer: TransferRow | null }; `changed: false` (the employee is already there) writes nothing.
//   400 NOT_AN_EMPLOYEE (a manager changes unit by assignment), 409 EMPLOYEE_INACTIVE, 400 INVALID_ORG_UNIT, 404 NOT_FOUND
export const transfer = (id, body) => api.post(`/users/${id}/transfer`, body).then((res) => res.data)

// GET /api/users/:id/transfers  (SUPER_ADMIN, ADMIN; an EMPLOYEE only for themselves, 403 otherwise; a MANAGER never)
//   query: page, limit -> { data: TransferRow[], meta } newest first
export const history = (id, params) => api.get(`/users/${id}/transfers`, { params: cleanParams(params) }).then((res) => res.data)

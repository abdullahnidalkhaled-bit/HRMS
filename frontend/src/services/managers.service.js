import { api, cleanParams } from './apiClient'

// Manager assignments (PUT /api/managers/:id/assignment, GET /api/managers/:id/assignments): SUPER_ADMIN and ADMIN only. The manager's
// unit is NEVER changed through a generic user update: this is the dedicated contract, and it writes the history in the same transaction.

// AssignmentRow = { id, managerId, previousUnitId|null, newUnitId, effectiveAt, actorId|null, reason|null, createdAt,
//                   previousUnit: { id, name }|null, newUnit: { id, name }, organizationId? (SUPER_ADMIN only) }
//   `previousUnit` is null for the first assignment. Names are the CURRENT names. `actorId` is only an id.

// PUT /api/managers/:id/assignment  body: { orgUnitId, reason? (3-500 after trimming; omit it, '' is a 400) }
//   -> 200 { changed, managerId, orgUnitId, assignment: AssignmentRow | null }; `changed: false` (already there) writes nothing.
//   400 NOT_A_MANAGER, 409 MANAGER_INACTIVE, 400 INVALID_OPERATION (yourself), 400 INVALID_ORG_UNIT, 404 NOT_FOUND
export const assign = (id, body) => api.put(`/managers/${id}/assignment`, body).then((res) => res.data)

// GET /api/managers/:id/assignments  query: page, limit -> { data: AssignmentRow[], meta } newest first
export const history = (id, params) => api.get(`/managers/${id}/assignments`, { params: cleanParams(params) }).then((res) => res.data)

import { api, cleanParams } from './apiClient'

// There is no list endpoint and no "include inactive" option: a deactivated unit is invisible to every one of these routes
// (the tree leaves it out with everything below it, GET /:id answers 404). Only history rows still carry its name.

// GET /api/org-units/tree[?organizationId=]  (everyone, scoped by role)
//   ADMIN: their Organization; MANAGER: own subtree; EMPLOYEE: own unit; SUPER_ADMIN: EVERY Organization's roots mixed together unless
//   `organizationId` names one. A foreign `organizationId` is 403 for anybody but a SUPER_ADMIN.
//   -> bare array of roots: [{ id, name, parentId, children: [...] }] (ACTIVE units only; no isActive flag, no organizationId)
export const tree = ({ organizationId } = {}) =>
  api.get('/org-units/tree', { params: cleanParams({ organizationId }) }).then((res) => res.data)

// GET /api/org-units/:id -> { id, name, parentId, createdAt, updatedAt, parent: {id,name}|null, _count: { children, users } }
//   `_count.children` counts ACTIVE children; `_count.users` counts ALL accounts with that unit, INACTIVE ones included
//   (so it is not what blocks a deactivation: see UNIT_NOT_EMPTY). 404 for an unknown, deactivated or foreign unit; 403 outside scope.
export const get = (id) => api.get(`/org-units/${id}`).then((res) => res.data)

// GET /api/org-units/:id/managers  (SUPER_ADMIN, ADMIN, MANAGER in their subtree) query: page, limit, isActive
//   -> { data: [{ id, name, email, isActive }], meta }  (inactive managers included unless filtered)
export const managers = (id, params) => api.get(`/org-units/${id}/managers`, { params: cleanParams(params) }).then((res) => res.data)

// POST /api/org-units (SUPER_ADMIN, ADMIN) body: { name, parentId?, organizationId? } -> 201 { id, name, parentId, createdAt, updatedAt }
//   `organizationId` is for a SUPER_ADMIN creating a ROOT unit (they have no Organization of their own). An ADMIN never sends it.
//   409 DUPLICATE_NAME, 400 INVALID_PARENT | INVALID_HIERARCHY | INVALID_ORGANIZATION
export const create = (body) => api.post('/org-units', body).then((res) => res.data)

// PATCH /api/org-units/:id (SUPER_ADMIN, ADMIN) body: { name?, parentId? (null = make it a root) }
export const update = (id, body) => api.patch(`/org-units/${id}`, body).then((res) => res.data)

// DELETE /api/org-units/:id -> 204. It DEACTIVATES: the row is kept (history names it). Refused while the unit has ACTIVE children or ACTIVE
//   accounts (409 UNIT_NOT_EMPTY { details: { children, users } }) and for the last (active) unit of an Organization (409 LAST_ORG_UNIT).
//   Nobody is moved automatically.
export const deactivate = (id) => api.delete(`/org-units/${id}`).then(() => undefined)

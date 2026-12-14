import { api, cleanParams } from './apiClient'

// The organizational units belong to ONE Organization and are the business of its ADMIN: the platform identity (SUPER_ADMIN) has none, and every route here answers it 403
// (the tree and a unit are read by ADMIN, MANAGER and EMPLOYEE; units are created, changed and deactivated by an ADMIN only).
// There is no list endpoint and no "include inactive" option: a deactivated unit is invisible to every one of these routes
// (the tree leaves it out with everything below it, GET /:id answers 404). Only history rows still carry its name.

// GET /api/org-units/tree  (ADMIN, MANAGER, EMPLOYEE) - takes NO parameter (the query is strict: any parameter is a 400); the Organization is the caller's own
//   ADMIN: their Organization; MANAGER: own subtree; EMPLOYEE: own unit.
//   -> bare array of roots: [{ id, name, parentId, children: [...] }] (ACTIVE units only; no isActive flag, no organizationId)
//   While the Organization is still in SETUP the tree is readable (it is empty) and creating its first unit is the one thing that works: see ORGANIZATION_SETUP_REQUIRED.
export const tree = () => api.get('/org-units/tree').then((res) => res.data)

// GET /api/org-units/:id (ADMIN, MANAGER, EMPLOYEE) -> { id, name, parentId, createdAt, updatedAt, parent: {id,name}|null, _count: { children, users } }
//   `_count.children` counts ACTIVE children; `_count.users` counts ALL accounts with that unit, INACTIVE ones included
//   (so it is not what blocks a deactivation: see UNIT_NOT_EMPTY). 404 for an unknown, deactivated or foreign unit; 403 outside scope.
export const get = (id) => api.get(`/org-units/${id}`).then((res) => res.data)

// GET /api/org-units/:id/managers  (ADMIN, MANAGER in their subtree) query: page, limit, isActive
//   -> { data: [{ id, name, email, isActive }], meta }  (inactive managers included unless filtered; no `role`: they are all managers)
export const managers = (id, params) => api.get(`/org-units/${id}/managers`, { params: cleanParams(params) }).then((res) => res.data)

// POST /api/org-units (ADMIN only) body: { name, parentId? } -> 201 { id, name, parentId, createdAt, updatedAt }  (strict: no `organizationId`, it is the caller's)
//   While the Organization is in SETUP only a ROOT unit may be created (409 ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT), and creating it COMPLETES the setup.
//   409 DUPLICATE_NAME, 400 INVALID_PARENT | INVALID_HIERARCHY
export const create = (body) => api.post('/org-units', body).then((res) => res.data)

// PATCH /api/org-units/:id (ADMIN only) body: { name?, parentId? (null = make it a root) }
export const update = (id, body) => api.patch(`/org-units/${id}`, body).then((res) => res.data)

// DELETE /api/org-units/:id (ADMIN only) -> 204. It DEACTIVATES: the row is kept (history names it). Refused while the unit has ACTIVE children or ACTIVE
//   accounts (409 UNIT_NOT_EMPTY { details: { children, users } }) and for the last (active) unit of an Organization (409 LAST_ORG_UNIT).
//   Nobody is moved automatically.
export const deactivate = (id) => api.delete(`/org-units/${id}`).then(() => undefined)

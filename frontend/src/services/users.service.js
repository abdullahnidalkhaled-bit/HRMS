import { api, cleanParams } from './apiClient'

// User = { id, name, email, role, isActive, orgUnitId|null, mustChangePassword, createdAt, updatedAt }
//   + `organizationId` (string|null) ONLY when the caller is a SUPER_ADMIN. No unit or Organization NAME is ever included: the UI joins
//   `orgUnitId` against the org tree. An ADMIN and a SUPER_ADMIN have no unit (orgUnitId null); a SUPER_ADMIN has no Organization.

// GET /api/users  (SUPER_ADMIN, ADMIN, MANAGER)
//   query: page, limit (<=100), orgUnitId, role (SUPER_ADMIN|ADMIN|MANAGER|EMPLOYEE), isActive ("true"|"false"), search, organizationId
//   Scope: SUPER_ADMIN everyone (narrowed by organizationId); ADMIN their Organization (never a SUPER_ADMIN; naming another Organization is 403);
//   MANAGER themselves + their unit subtree. Inactive accounts are included unless isActive=true.
//   -> { data: User[], meta: { page, limit, total, totalPages } } newest first
export const list = (params) => api.get('/users', { params: cleanParams(params) }).then((res) => res.data)

// GET /api/users/:id  (self; MANAGER in their tree; ADMIN in their Organization; SUPER_ADMIN anyone)
//   404 for another Organization's account (the same answer as an unknown id), 403 for an account of the same Organization out of scope
export const get = (id) => api.get(`/users/${id}`).then((res) => res.data)

// POST /api/users  (SUPER_ADMIN, ADMIN) body: { name, email, password, role?, orgUnitId?, organizationId? } -> 201 User
//   ADMIN creates MANAGER and EMPLOYEE only; SUPER_ADMIN also ADMIN (with `organizationId`, and NO unit); nobody creates a SUPER_ADMIN.
//   A MANAGER / EMPLOYEE needs `orgUnitId` (400 INVALID_ORG_UNIT otherwise). 409 CONFLICT: the e-mail is taken (globally unique).
export const create = (body) => api.post('/users', body).then((res) => res.data)

// PATCH /api/users/:id  body (all optional, at least one): name, email, password, currentPassword, role, isActive, orgUnitId
//   - self: name + password (with currentPassword) only. Changing your own password revokes EVERY token, yours included (log in again).
//   - an administrator never changes their own role / isActive / unit (400 INVALID_OPERATION).
//   - MANAGER <-> EMPLOYEE is a role change; the unit of a MANAGER / EMPLOYEE changes through PUT /managers/:id/assignment and
//     POST /users/:id/transfer, NOT through here (this route would also record it, but without the dedicated contract).
//   - re-activating an account whose unit was deactivated needs a new `orgUnitId` in the same request (400 INVALID_ORG_UNIT).
export const update = (id, body) => api.patch(`/users/${id}`, body).then((res) => res.data)

// DELETE /api/users/:id -> 200 with the deactivated User (a soft delete; NOT 204). 409 LAST_ADMIN | LAST_SUPER_ADMIN.
export const deactivate = (id) => api.delete(`/users/${id}`).then((res) => res.data)

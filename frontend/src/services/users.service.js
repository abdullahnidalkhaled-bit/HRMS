import { api, cleanParams } from './apiClient'

// User = { id, name, email, role, isActive, orgUnitId|null, mustChangePassword, createdAt, updatedAt }
//   + `organizationId` (string|null) ONLY when the caller is a SUPER_ADMIN. No unit or Organization NAME is ever included: the UI joins
//   `orgUnitId` against the org tree. An ADMIN and a SUPER_ADMIN have no unit (orgUnitId null); a SUPER_ADMIN has no Organization.
//   A MANAGER sees ANOTHER manager of their own unit subtree as the LIMITED view { id, name, email, role, isActive }: no orgUnitId, createdAt, updatedAt or
//   mustChangePassword. The backend omits them on purpose: they are not "null", they are not shown to this caller.

// GET /api/users  (SUPER_ADMIN, ADMIN, MANAGER)
//   query: page, limit (<=100), orgUnitId, role (SUPER_ADMIN|ADMIN|MANAGER|EMPLOYEE), isActive ("true"|"false"), search, organizationId
//   Scope: SUPER_ADMIN the ADMIN ACCOUNTS only (never an operational account), narrowed by organizationId; ADMIN their Organization (never a SUPER_ADMIN; naming
//   another Organization is 403); MANAGER themselves + the people of their OWN UNIT and the units below it (managers outside that scope are absent from the rows AND from
//   meta.total). Inactive accounts are included unless isActive=true.
//   -> { data: User[], meta: { page, limit, total, totalPages } } newest first (createdAt DESC, id DESC: the pages never repeat or skip a user)
export const list = (params) => api.get('/users', { params: cleanParams(params) }).then((res) => res.data)

// GET /api/users/:id  (self; MANAGER in their unit subtree; ADMIN in their Organization; SUPER_ADMIN an ADMIN or SUPER_ADMIN account)
//   404 for another Organization's account or an operational account asked by a SUPER_ADMIN (the same answer as an unknown id);
//   403 for an account of the same Organization that is out of the caller's scope (a manager outside the subtree included)
export const get = (id) => api.get(`/users/${id}`).then((res) => res.data)

// POST /api/users  (SUPER_ADMIN, ADMIN) body: { name, email, password, role?, orgUnitId?, organizationId? } -> 201 User
//   An ADMIN creates MANAGER and EMPLOYEE accounts (with `orgUnitId`) only; a SUPER_ADMIN creates ADMIN accounts ONLY (with `organizationId`, and NO unit); nobody
//   creates a SUPER_ADMIN. A MANAGER / EMPLOYEE needs `orgUnitId` (400 INVALID_ORG_UNIT otherwise). 409 CONFLICT: the e-mail is taken (globally unique).
export const create = (body) => api.post('/users', body).then((res) => res.data)

// PATCH /api/users/:id  body (all optional, at least one; strict): name, email, password, currentPassword, role, isActive, orgUnitId
//   - self: name + password (with currentPassword) only. Changing your own password revokes EVERY token, yours included (log in again).
//   - an ADMIN manages MANAGER and EMPLOYEE accounts of their Organization, a SUPER_ADMIN ADMIN and SUPER_ADMIN accounts; nobody changes their OWN role / isActive / unit
//     (400 INVALID_OPERATION).
//   - a MANAGER activates or deactivates an EMPLOYEE of their unit subtree with the body { isActive } and NOTHING else (any other field, a non-employee, or an employee
//     outside the subtree is 403; another Organization's account is 404).
//   - MANAGER <-> EMPLOYEE is a role change; the unit of a MANAGER / EMPLOYEE changes through PUT /managers/:id/assignment and
//     POST /users/:id/transfer, NOT through here (this route would also record it, but without the dedicated contract).
//   - re-activating an account whose unit was deactivated needs a new `orgUnitId` in the same request (400 INVALID_ORG_UNIT).
export const update = (id, body) => api.patch(`/users/${id}`, body).then((res) => res.data)

// DELETE /api/users/:id (SUPER_ADMIN, ADMIN) -> 200 with the deactivated User (a soft delete; NOT 204). 409 LAST_ADMIN | LAST_SUPER_ADMIN.
export const deactivate = (id) => api.delete(`/users/${id}`).then((res) => res.data)

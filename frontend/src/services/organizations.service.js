import { api, cleanParams } from './apiClient'

// /api/organizations: SUPER_ADMIN only (an ADMIN cannot even read their own Organization: the backend answers 403).
// Organization = { id, name, isActive, setupCompletedAt|null, setupComplete, createdAt, updatedAt }. `setupComplete` is false while the Organization is IN SETUP: it has its
// first ADMIN but no unit yet, and its people can do nothing but create that first unit (ORGANIZATION_SETUP_REQUIRED). Nothing else: no counts, no unit list, no admin list.

// GET /api/organizations  query: page, limit (<=100), isActive ("true"|"false"; default: both), search, setupComplete ("true"|"false": complete / still in setup)
//   -> { data, meta } newest first
export const list = (params) => api.get('/organizations', { params: cleanParams(params) }).then((res) => res.data)

// GET /api/organizations/:id -> Organization; 404 NOT_FOUND
export const get = (id) => api.get(`/organizations/${id}`).then((res) => res.data)

// POST /api/organizations  body (strict): { name 2-100, admin: { name 2-100, email, password } }
//   -> 201 { ...Organization, admin: { id, name, email, role: 'ADMIN', isActive, orgUnitId: null, mustChangePassword: true, ... } }
//   The Organization is born IN SETUP and WITHOUT a unit (a `unitName` is refused with 400): its first ADMIN creates the first unit, which completes the setup.
//   409 CONFLICT (the admin's e-mail is taken: nothing was created), 400 VALIDATION_ERROR (fields admin.name, admin.email, admin.password...)
export const create = (body) => api.post('/organizations', body).then((res) => res.data)

// PATCH /api/organizations/:id  body: { name?, isActive? } (at least one) -> Organization
//   Deactivating ends every session of the Organization (its people get 401); re-activating needs an active unit:
//   409 ORGANIZATION_HAS_NO_ACTIVE_UNIT
export const update = (id, body) => api.patch(`/organizations/${id}`, body).then((res) => res.data)

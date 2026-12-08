import { api, cleanParams } from './apiClient'

// GET /api/users  (ADMIN, MANAGER scoped to their tree)
//   query: page, limit (<=100), orgUnitId, role, isActive ("true"|"false"), search
//   -> { data: User[], meta: { page, limit, total, totalPages } }
export const list = (params) => api.get('/users', { params: cleanParams(params) }).then((res) => res.data)

// GET /api/users/:id  (self, MANAGER within tree, ADMIN)
//   -> User { id, name, email, role, isActive, orgUnitId, mustChangePassword, createdAt, updatedAt }
export const get = (id) => api.get(`/users/${id}`).then((res) => res.data)

// POST /api/users  (ADMIN)  body: { name, email, password, role?, orgUnitId? } -> 201 User
export const create = (body) => api.post('/users', body).then((res) => res.data)

// PATCH /api/users/:id  (ADMIN: any field; self: name + password with currentPassword)
//   body (all optional, at least one): name, email, password, currentPassword, role, isActive, orgUnitId
export const update = (id, body) => api.patch(`/users/${id}`, body).then((res) => res.data)

// DELETE /api/users/:id  (ADMIN) -> the deactivated User (soft delete; re-activate with update(id, { isActive: true }))
export const deactivate = (id) => api.delete(`/users/${id}`).then((res) => res.data)

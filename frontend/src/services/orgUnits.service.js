import { api } from './apiClient'

// GET /api/org-units/tree  (everyone, scoped by role: ADMIN all, MANAGER own subtree, EMPLOYEE own unit)
//   -> bare array of roots: [{ id, name, parentId, children: [...] }]
export const tree = () => api.get('/org-units/tree').then((res) => res.data)

// GET /api/org-units/:id -> { id, name, parentId, createdAt, updatedAt, parent: {id,name}|null, _count: { children, users } }
export const get = (id) => api.get(`/org-units/${id}`).then((res) => res.data)

// POST /api/org-units (ADMIN) body: { name, parentId? } -> 201 { id, name, parentId, createdAt, updatedAt }
export const create = (body) => api.post('/org-units', body).then((res) => res.data)

// PATCH /api/org-units/:id (ADMIN) body: { name?, parentId? (null = make it a root) }
export const update = (id, body) => api.patch(`/org-units/${id}`, body).then((res) => res.data)

// DELETE /api/org-units/:id (ADMIN) -> 204; 409 UNIT_NOT_EMPTY { details: { children, users } }
export const remove = (id) => api.delete(`/org-units/${id}`).then(() => undefined)

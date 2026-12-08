import { api } from './apiClient'

// POST /api/auth/login -> { token, user: { id, name, email, role, mustChangePassword } }
export const login = ({ email, password }) =>
  api.post('/auth/login', { email, password }, { anonymous: true }).then((res) => res.data)

// GET /api/auth/me -> { user: { id, role, orgUnitId, isActive, mustChangePassword } }  (no name / e-mail)
export const me = () => api.get('/auth/me').then((res) => res.data.user)

// POST /api/auth/logout -> 204. Revokes EVERY token of the user (all devices).
export const logout = () => api.post('/auth/logout').then(() => undefined)

// POST /api/auth/forgot-password -> 202 { message } (always the same answer)
export const forgotPassword = ({ email }) =>
  api.post('/auth/forgot-password', { email }, { anonymous: true }).then((res) => res.data)

// POST /api/auth/reset-password -> { message }; 400 INVALID_RESET_TOKEN when the link is invalid, expired or used
export const resetPassword = ({ token, password }) =>
  api.post('/auth/reset-password', { token, password }, { anonymous: true }).then((res) => res.data)

import { api } from './apiClient'

// POST /api/auth/login -> { token, user: { id, name, email, role, mustChangePassword } }
export const login = ({ email, password }) =>
  api.post('/auth/login', { email, password }, { anonymous: true }).then((res) => res.data)

// GET /api/auth/me -> { user: { id, role, orgUnitId, isActive, mustChangePassword, organization, modules } }  (no name / e-mail)
//   organization: { setupComplete } for somebody who belongs to an Organization (false: its first unit does not exist yet), null for the platform identity (SUPER_ADMIN)
//   modules: the codes of the OPTIONAL modules effectively available to the Organization (entitled AND activated), sorted; [] for the platform identity.
//   Core capabilities are not modules and are not listed. It is for the interface's navigation only: every operation checks it again.
export const me = () => api.get('/auth/me').then((res) => res.data.user)

// POST /api/auth/logout -> 204. Revokes EVERY token of the user (all devices).
export const logout = () => api.post('/auth/logout').then(() => undefined)

// POST /api/auth/forgot-password -> 202 { message } (always the same answer)
export const forgotPassword = ({ email }) =>
  api.post('/auth/forgot-password', { email }, { anonymous: true }).then((res) => res.data)

// POST /api/auth/reset-password -> { message }; 400 INVALID_RESET_TOKEN when the link is invalid, expired or used
export const resetPassword = ({ token, password }) =>
  api.post('/auth/reset-password', { token, password }, { anonymous: true }).then((res) => res.data)

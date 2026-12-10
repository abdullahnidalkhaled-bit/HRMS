// What each role may do, as enforced by the BACKEND (src/modules/*/*.routes.js `authorize(...)` and the policy in
// src/utils/permissions.js). The frontend only mirrors it to show the right navigation and actions: it never grants anything.
// The backend authorizes every request again, and every 403 / 404 it answers is handled wherever it can happen.
//
// Roles that exist in the backend: SUPER_ADMIN (no Organization, installation-wide), ADMIN (one Organization, no unit),
// MANAGER and EMPLOYEE (one Organization, one unit).
export const ROLES = ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'EMPLOYEE']

const ABILITIES = {
  // organizations (POST/GET/PATCH/DELETE /api/organizations: SUPER_ADMIN only)
  'organizations:manage': ['SUPER_ADMIN'],
  // users
  'users:list': ['SUPER_ADMIN', 'ADMIN', 'MANAGER'], // a MANAGER only receives their own unit tree (and themselves)
  'users:create': ['SUPER_ADMIN', 'ADMIN'],
  'users:manage': ['SUPER_ADMIN', 'ADMIN'], // the route gate; WHICH accounts is the policy below (canManageAccount)
  // organizational units
  'orgUnits:manage': ['SUPER_ADMIN', 'ADMIN'],
  'orgUnits:members': ['SUPER_ADMIN', 'ADMIN', 'MANAGER'], // listing the users of a unit goes through GET /users
  'orgUnits:managers': ['SUPER_ADMIN', 'ADMIN', 'MANAGER'], // GET /org-units/:id/managers
  // manager assignments (PUT /managers/:id/assignment, GET /managers/:id/assignments)
  'managers:assign': ['SUPER_ADMIN', 'ADMIN'],
  // employee transfers (POST /users/:id/transfer; GET /users/:id/transfers also answers an EMPLOYEE for their own history)
  'employees:transfer': ['SUPER_ADMIN', 'ADMIN'],
  'transfers:read': ['SUPER_ADMIN', 'ADMIN', 'EMPLOYEE'],
  // attendance: only people who work in a unit record it (POST /attendance/check-in|check-out: MANAGER, EMPLOYEE)
  'attendance:record': ['MANAGER', 'EMPLOYEE'],
  'attendance:team': ['SUPER_ADMIN', 'ADMIN', 'MANAGER'],
  'attendance:correct': ['SUPER_ADMIN', 'ADMIN'],
}

export const can = (role, ability) => ABILITIES[ability]?.includes(role) ?? false

// ---- the account policy, as far as the UI needs it to offer only what can succeed ---------------------------------------
// (src/utils/permissions.js of the backend: CREATABLE_ROLES / MANAGEABLE_ROLES.) These helpers decide which CHOICES to show;
// a refusal by the backend is still handled when the UI and the server ever disagree.

/** Roles an actor may create through POST /users. Nobody creates a SUPER_ADMIN through the API. */
export const creatableRoles = (actorRole) =>
  ({ SUPER_ADMIN: ['ADMIN', 'MANAGER', 'EMPLOYEE'], ADMIN: ['MANAGER', 'EMPLOYEE'] })[actorRole] ?? []

/** May the actor edit / reset the password of / deactivate this account? (ADMIN: MANAGER and EMPLOYEE only.) */
export function canManageAccount(actorRole, targetRole) {
  if (actorRole === 'SUPER_ADMIN') return true
  if (actorRole === 'ADMIN') return targetRole === 'MANAGER' || targetRole === 'EMPLOYEE'
  return false
}

/** The role an account may be switched to: MANAGER <-> EMPLOYEE. ADMIN is granted and removed with a coupled unit change, SUPER_ADMIN never. */
export const switchableRoles = (targetRole) => (targetRole === 'MANAGER' || targetRole === 'EMPLOYEE' ? ['MANAGER', 'EMPLOYEE'] : [])

/** An active MANAGER or EMPLOYEE belongs to a unit; an ADMIN and a SUPER_ADMIN to none. */
export const roleHasUnit = (role) => role === 'MANAGER' || role === 'EMPLOYEE'

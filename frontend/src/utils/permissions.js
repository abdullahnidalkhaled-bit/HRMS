// What each role may do, as enforced by the BACKEND (src/modules/*/*.routes.js `authorize(...)` and the policy in
// src/utils/permissions.js). The frontend only mirrors it to show the right navigation and actions: it never grants anything.
// The backend authorizes every request again, and every 403 / 404 it answers is handled wherever it can happen.
//
// Roles that exist in the backend: SUPER_ADMIN (the PLATFORM identity: no Organization, no unit, nothing operational), ADMIN (one
// Organization, no unit), MANAGER and EMPLOYEE (one Organization, one unit).
export const ROLES = ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'EMPLOYEE']

const ABILITIES = {
  // the platform: organizations, and the subscription machinery (module catalog, plans, an organization's subscription and modules). Only the platform identity.
  'organizations:manage': ['SUPER_ADMIN'],
  'platform:manage': ['SUPER_ADMIN'],
  // what an ADMIN may read about their own Organization's plan and modules (GET /api/subscription): read only
  'subscription:viewOwn': ['ADMIN'],
  // users. A SUPER_ADMIN's list holds the ADMIN accounts only; a MANAGER's holds themselves and their own unit subtree.
  'users:list': ['SUPER_ADMIN', 'ADMIN', 'MANAGER'],
  'users:create': ['SUPER_ADMIN', 'ADMIN'],
  'users:manage': ['SUPER_ADMIN', 'ADMIN'], // the route gate; WHICH accounts is the policy below (canManageAccount)
  // the one thing a MANAGER does to somebody else: activate / deactivate an EMPLOYEE of their unit subtree (PATCH /users/:id { isActive })
  'employees:setStatus': ['MANAGER'],
  // organizational units: the platform identity has none (the tree answers 403); only an ADMIN structures them
  'orgUnits:view': ['ADMIN', 'MANAGER', 'EMPLOYEE'],
  'orgUnits:manage': ['ADMIN'],
  'orgUnits:members': ['ADMIN', 'MANAGER'], // listing the users of a unit goes through GET /users
  'orgUnits:managers': ['ADMIN', 'MANAGER'], // GET /org-units/:id/managers
  // manager assignments (PUT /managers/:id/assignment, GET /managers/:id/assignments): ADMIN only
  'managers:assign': ['ADMIN'],
  // employee transfers (POST /users/:id/transfer: ADMIN only; GET /users/:id/transfers also answers an EMPLOYEE for their own history)
  'employees:transfer': ['ADMIN'],
  'transfers:read': ['ADMIN', 'EMPLOYEE'],
  // attendance: only people who work in a unit record it (MANAGER, EMPLOYEE); an ADMIN reads and corrects the Organization's, a MANAGER reads their scope's
  'attendance:record': ['MANAGER', 'EMPLOYEE'],
  'attendance:team': ['ADMIN', 'MANAGER'],
  'attendance:correct': ['ADMIN'],
}

export const can = (role, ability) => ABILITIES[ability]?.includes(role) ?? false

// ---- the account policy, as far as the UI needs it to offer only what can succeed ---------------------------------------
// (src/utils/permissions.js of the backend: CREATABLE_ROLES / MANAGEABLE_ROLES.) These helpers decide which CHOICES to show;
// a refusal by the backend is still handled when the UI and the server ever disagree.

/** Roles an actor may create through POST /users. A SUPER_ADMIN creates ADMIN accounts and nothing else; nobody creates a SUPER_ADMIN. */
export const creatableRoles = (actorRole) => ({ SUPER_ADMIN: ['ADMIN'], ADMIN: ['MANAGER', 'EMPLOYEE'] })[actorRole] ?? []

/** The roles whose accounts an actor may edit / reset the password of / deactivate through the administrators' routes. */
const MANAGEABLE_ROLES = { SUPER_ADMIN: ['SUPER_ADMIN', 'ADMIN'], ADMIN: ['MANAGER', 'EMPLOYEE'] }

/** May the actor edit / reset the password of / deactivate this account? (SUPER_ADMIN: administrators only; ADMIN: MANAGER and EMPLOYEE only.) */
export const canManageAccount = (actorRole, targetRole) => MANAGEABLE_ROLES[actorRole]?.includes(targetRole) ?? false

/**
 * May this MANAGER be offered "activate / deactivate" for this account? Only for an EMPLOYEE who is not themselves. Whether the employee is in the manager's unit
 * subtree is the BACKEND's decision (403 when not): the UI cannot establish it and does not try.
 */
export const canSetEmployeeStatus = (actor, target) => can(actor?.role, 'employees:setStatus') && target?.role === 'EMPLOYEE' && target.id !== actor.id

/** The role an account may be switched to: MANAGER <-> EMPLOYEE. ADMIN is granted and removed with a coupled unit change, SUPER_ADMIN never. */
export const switchableRoles = (targetRole) => (targetRole === 'MANAGER' || targetRole === 'EMPLOYEE' ? ['MANAGER', 'EMPLOYEE'] : [])

/** An active MANAGER or EMPLOYEE belongs to a unit; an ADMIN and a SUPER_ADMIN to none. */
export const roleHasUnit = (role) => role === 'MANAGER' || role === 'EMPLOYEE'

/**
 * Whose attendance history a page may ask for (GET /attendance?userId=): the actor needs the team ability and the account must be one that records attendance. A MANAGER
 * sees the attendance of themselves and of the people of their subtree, never of ANOTHER manager (that manager is shown to them as a limited record and the backend
 * has nothing to give for them), so nothing is requested for one; an ADMIN is not narrowed.
 */
export const canViewAttendanceOf = (actor, target) =>
  can(actor?.role, 'attendance:team') && roleHasUnit(target?.role) && !(actor.role === 'MANAGER' && target.role === 'MANAGER' && target.id !== actor.id)

/**
 * The LIMITED view of an account: { id, name, email, role, isActive } and nothing else, which is what a MANAGER receives for ANOTHER manager of their subtree. The other
 * fields are ABSENT (not null): the backend does not show them to this caller. A MANAGER / EMPLOYEE record that has an `orgUnitId` (even a null one) is a full record.
 */
export const isLimitedUserRecord = (record) => roleHasUnit(record?.role) && record.orgUnitId === undefined

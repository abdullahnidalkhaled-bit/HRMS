// What each role may do, as enforced by the BACKEND (src/modules/*/*.routes.js `authorize(...)` and the service-level
// checks). The frontend only mirrors it to show the right navigation and actions: the backend stays the authority and
// every call is still checked there (a 403 is handled wherever it can happen).
//
// Roles that exist in the backend: ADMIN, MANAGER, EMPLOYEE.
export const ROLES = ['ADMIN', 'MANAGER', 'EMPLOYEE']

const ABILITIES = {
  // users
  'users:list': ['ADMIN', 'MANAGER'], // a MANAGER only sees their own unit tree (and themselves)
  'users:create': ['ADMIN'],
  'users:manage': ['ADMIN'], // edit any field, change role / unit / status, reset a password
  'users:deactivate': ['ADMIN'],
  // organization
  'orgUnits:manage': ['ADMIN'],
  'orgUnits:members': ['ADMIN', 'MANAGER'], // listing the users of a unit goes through GET /users
  // attendance
  'attendance:team': ['ADMIN', 'MANAGER'],
  'attendance:correct': ['ADMIN'],
}

export const can = (role, ability) => ABILITIES[ability]?.includes(role) ?? false

import { roleHasUnit, switchableRoles } from '@/utils/permissions'

// The request bodies of the user forms, built in one place so the rules about WHICH fields a request may carry are testable and
// are not scattered over the components. The backend validates every one of them again.

/**
 * POST /api/users.
 *   - a MANAGER / EMPLOYEE carries `orgUnitId` (the initial placement; the backend records it in the matching history) and never
 *     `organizationId` (it is the unit's);
 *   - an ADMIN carries `organizationId` (only a SUPER_ADMIN creates one, and creates nothing else) and NO unit.
 */
export function buildCreateUserPayload(values) {
  const body = { name: values.name, email: values.email, password: values.password, role: values.role }
  if (roleHasUnit(values.role)) body.orgUnitId = values.orgUnitId
  else if (values.role === 'ADMIN') body.organizationId = values.organizationId
  return body
}

/**
 * PATCH /api/users/:id, only the fields that changed (the backend answers 400 "Nothing to update" for an empty body, so the form closes
 * without a request instead).
 *   - never `orgUnitId`: the unit of a MANAGER changes through PUT /managers/:id/assignment and the unit of an EMPLOYEE through
 *     POST /users/:id/transfer, which record who / when / why;
 *   - never `isActive`: that is the activate / deactivate action;
 *   - `role` only for MANAGER <-> EMPLOYEE, and never on your own account (the backend answers 400 INVALID_OPERATION).
 */
export function buildUpdateUserPayload(user, values, { isSelf = false } = {}) {
  const body = {}
  if (values.name !== user.name) body.name = values.name
  if (values.email !== user.email) body.email = values.email
  if (!isSelf && values.role !== user.role && switchableRoles(user.role).includes(values.role)) body.role = values.role
  return body
}

/**
 * PATCH /api/users/:id to re-activate an account. An account whose unit was deactivated cannot come back to it: the backend answers
 * 400 INVALID_ORG_UNIT unless the SAME request names an active unit. `orgUnitId` is therefore sent only when the unit had to be chosen.
 */
export function buildActivatePayload({ chosenUnitId } = {}) {
  return chosenUnitId ? { isActive: true, orgUnitId: chosenUnitId } : { isActive: true }
}

/**
 * PATCH /api/users/:id for a MANAGER activating or deactivating an EMPLOYEE of their subtree: `{ isActive }` and NOTHING else, in both directions (any other field is 403,
 * and a manager never deactivates through DELETE, which is for administrators). A unit is never sent: if the employee's unit is no longer active the backend answers 400
 * INVALID_ORG_UNIT and an administrator has to place the employee.
 */
export function buildEmployeeStatusPayload(isActive) {
  return { isActive: Boolean(isActive) }
}

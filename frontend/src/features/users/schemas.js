import { z } from 'zod'
import { creatableRoles, roleHasUnit, switchableRoles } from '@/utils/permissions'
import { emailField, nameField, passwordField, withPasswordConfirmation } from '@/utils/schemas'

// POST /api/users: name, email, password, role (default EMPLOYEE), orgUnitId, organizationId. Unknown fields are refused.
// The role choices depend on the actor (an ADMIN creates MANAGER and EMPLOYEE; a SUPER_ADMIN creates ADMIN only), and what else is required
// depends on the role: a MANAGER / EMPLOYEE needs a unit, an ADMIN needs an Organization and has no unit.
export const createUserSchema = (actorRole) =>
  z
    .object({
      name: nameField,
      email: emailField,
      password: passwordField,
      role: z.enum(creatableRoles(actorRole), { error: 'validation.required' }),
      orgUnitId: z.string(), // '' = none chosen
      organizationId: z.string(), // a SUPER_ADMIN's choice; '' = none chosen
    })
    .superRefine((data, ctx) => {
      if (roleHasUnit(data.role) && !data.orgUnitId) ctx.addIssue({ code: 'custom', path: ['orgUnitId'], message: 'validation.unitRequired' })
      if (actorRole === 'SUPER_ADMIN' && !data.organizationId) ctx.addIssue({ code: 'custom', path: ['organizationId'], message: 'validation.organizationRequired' })
    })

// PATCH /api/users/:id by an administrator: the fields that are theirs to change. The unit is NOT here: it changes through a transfer
// (EMPLOYEE) or a manager assignment (MANAGER), and `isActive` through the activate / deactivate action.
export const editUserSchema = (targetRole) =>
  z.object({
    name: nameField,
    email: emailField,
    role: z.enum(switchableRoles(targetRole).length ? switchableRoles(targetRole) : [targetRole]),
  })

// PATCH /api/users/:id { password } by an ADMIN / SUPER_ADMIN for ANOTHER user.
export const adminPasswordSchema = withPasswordConfirmation(
  z.object({ password: passwordField, confirm: z.string().min(1, 'validation.required') }),
)

// PATCH /api/users/:id { name } by the user themselves.
export const profileSchema = z.object({ name: nameField })

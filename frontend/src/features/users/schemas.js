import { z } from 'zod'
import { emailField, nameField, passwordField, roleField, withPasswordConfirmation } from '@/utils/schemas'

// POST /api/users: name, email, password, role (default EMPLOYEE), orgUnitId (optional / null). Unknown fields are refused.
export const createUserSchema = z.object({
  name: nameField,
  email: emailField,
  password: passwordField,
  role: roleField,
  orgUnitId: z.string(), // '' = no unit
})

// PATCH /api/users/:id by an ADMIN.
export const editUserSchema = z.object({
  name: nameField,
  email: emailField,
  role: roleField,
  orgUnitId: z.string(),
  isActive: z.boolean(),
})

// PATCH /api/users/:id { password } by an ADMIN for ANOTHER user.
export const adminPasswordSchema = withPasswordConfirmation(
  z.object({ password: passwordField, confirm: z.string().min(1, 'validation.required') }),
)

// PATCH /api/users/:id { name } by the user themselves.
export const profileSchema = z.object({ name: nameField })

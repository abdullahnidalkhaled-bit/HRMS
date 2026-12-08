import { z } from 'zod'

// Field rules that mirror the backend's Zod schemas (src/modules/users/users.schemas.js, auth.routes.js,
// org-units.schemas.js). The messages are translation keys: <Field> translates them. The backend stays the authority.

export const nameField = z.string().trim().min(2, 'validation.nameMin').max(100, 'validation.nameMax')

export const emailField = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, 'validation.required')
  .max(254, 'validation.emailMax')
  .refine((value) => z.email().safeParse(value).success, 'validation.email')

// 8-128 characters, at least one letter A-Z and one digit (the backend tests /[A-Za-z]/ and /\d/).
export const passwordField = z
  .string()
  .min(8, 'validation.passwordMin')
  .max(128, 'validation.passwordMax')
  .regex(/[A-Za-z]/, 'validation.passwordLetter')
  .regex(/\d/, 'validation.passwordDigit')

export const currentPasswordField = z.string().min(1, 'validation.required').max(128, 'validation.passwordMax')

export const unitNameField = z.string().trim().min(1, 'validation.required').max(100, 'validation.unitNameMax')

export const roleField = z.enum(['ADMIN', 'MANAGER', 'EMPLOYEE'], { error: 'validation.required' })

/** `confirm` must equal `password` (shown on the confirmation field). */
export const withPasswordConfirmation = (schema, passwordKey = 'password') =>
  schema.refine((data) => data[passwordKey] === data.confirm, { path: ['confirm'], message: 'validation.passwordMismatch' })

import { z } from 'zod'

// Field rules that mirror the backend's Zod schemas (src/modules/users/users.schemas.js, auth.routes.js,
// org-units.schemas.js, organizations.schemas.js, manager-assignments / employee-transfers schemas). The messages are translation
// keys: <Field> translates them. The backend stays the authority: these only save a round trip for rules that need no data.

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

export const organizationNameField = z.string().trim().min(2, 'validation.nameMin').max(100, 'validation.nameMax')

export const roleField = z.enum(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'EMPLOYEE'], { error: 'validation.required' })

/**
 * The optional reason of a transfer or a manager assignment. The backend takes 3-500 characters after trimming and answers 400 for an
 * EMPTY string, so an empty field must be OMITTED from the request, not sent (see `optionalReason`).
 */
export const reasonField = z
  .string()
  .trim()
  .max(500, 'validation.reasonMax')
  .refine((value) => value === '' || value.length >= 3, 'validation.reasonMin')

/** '' -> undefined (leave the field out of the body); otherwise the trimmed text. */
export const optionalReason = (value) => {
  const text = (value ?? '').trim()
  return text === '' ? undefined : text
}

/** A MANDATORY reason (suspending a subscription, granting or revoking a module exception): 3-500 characters after trimming, sent trimmed. */
export const requiredReasonField = z.string().trim().min(1, 'validation.required').min(3, 'validation.reasonMin').max(500, 'validation.reasonMax')

/** `confirm` must equal `password` (shown on the confirmation field). */
export const withPasswordConfirmation = (schema, passwordKey = 'password') =>
  schema.refine((data) => data[passwordKey] === data.confirm, { path: ['confirm'], message: 'validation.passwordMismatch' })

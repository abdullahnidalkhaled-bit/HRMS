import { z } from 'zod'
import { currentPasswordField, emailField, passwordField, withPasswordConfirmation } from '@/utils/schemas'

export const loginSchema = z.object({
  email: emailField,
  password: z.string().min(1, 'validation.required').max(128, 'validation.passwordMax'),
})

export const forgotPasswordSchema = z.object({ email: emailField })

// The backend wants a token of 20-200 characters (the link carries it; the "reset code" mail variant asks to type it).
export const resetPasswordSchema = withPasswordConfirmation(
  z.object({
    token: z.string().trim().min(20, 'validation.resetToken').max(200, 'validation.resetToken'),
    password: passwordField,
    confirm: z.string().min(1, 'validation.required'),
  }),
)

export const changePasswordSchema = withPasswordConfirmation(
  z.object({
    currentPassword: currentPasswordField,
    password: passwordField,
    confirm: z.string().min(1, 'validation.required'),
  }),
).refine((data) => data.password !== data.currentPassword, {
  path: ['password'],
  message: 'validation.passwordSame',
})

import { useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import { KeyRound, Loader2, LogOut } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { Field } from '@/components/common/Field'
import { PasswordInput } from '@/components/common/PasswordInput'
import { PasswordRules } from '@/components/common/PasswordRules'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/AuthContext'
import { changePasswordSchema } from '@/features/auth/schemas'
import * as usersService from '@/services/users.service'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'

/**
 * Shown while `mustChangePassword` is true (an administrator chose the password). The backend refuses everything except
 * this change (PATCH /users/<own id>), /auth/me and logout until it is done.
 * Changing the password revokes the user's tokens, so the session ends and the user signs in again with the new one.
 */
export default function ChangePasswordPage() {
  const { t } = useTranslation()
  const { user, logout, endSession } = useAuth()
  const [serverError, setServerError] = useState(null)

  const {
    register,
    handleSubmit,
    setError,
    control,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: { currentPassword: '', password: '', confirm: '' },
  })
  const password = useWatch({ control, name: 'password' }) // drives the live password checklist

  const change = useMutation({
    mutationFn: ({ currentPassword, password }) => usersService.update(user.id, { currentPassword, password }),
    onSuccess: () => endSession('passwordChanged'),
    onError: (error) => {
      if (error.code === 'INVALID_CURRENT_PASSWORD') setError('currentPassword', { message: 'validation.currentPasswordWrong' })
      else if (!applyServerFieldErrors(error, setError, ['password', 'currentPassword'])) setServerError(getErrorMessage(error))
    },
  })

  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <div className="flex size-11 items-center justify-center rounded-full bg-warning-soft text-warning">
          <KeyRound className="size-5" aria-hidden="true" />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{t('auth.mustChangeTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('auth.mustChangeText')}</p>
      </div>

      <form
        onSubmit={handleSubmit((values) => {
          setServerError(null)
          change.mutate(values)
        })}
        noValidate
        className="space-y-5"
      >
        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <Field label={t('auth.temporaryPassword')} error={errors.currentPassword} hint={t('auth.temporaryPasswordHint')} required>
          {(props) => <PasswordInput {...props} {...register('currentPassword')} autoComplete="current-password" />}
        </Field>

        <Field label={t('auth.newPassword')} error={errors.password} required>
          {(props) => <PasswordInput {...props} {...register('password')} autoComplete="new-password" />}
        </Field>
        <PasswordRules value={password} />

        <Field label={t('auth.confirmPassword')} error={errors.confirm} required>
          {(props) => <PasswordInput {...props} {...register('confirm')} autoComplete="new-password" />}
        </Field>

        <Button type="submit" size="lg" className="w-full" disabled={change.isPending}>
          {change.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
          {t('auth.changePassword')}
        </Button>
      </form>

      <Button variant="ghost" className="w-full text-muted-foreground" onClick={logout}>
        <LogOut className="rtl-flip size-4" aria-hidden="true" />
        {t('auth.signOut')}
      </Button>
    </div>
  )
}

import { useEffect, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Field } from '@/components/common/Field'
import { PasswordInput } from '@/components/common/PasswordInput'
import { PasswordRules } from '@/components/common/PasswordRules'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { adminPasswordSchema } from '@/features/users/schemas'
import { useUpdateUser } from '@/features/users/hooks'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'

/**
 * An ADMIN sets a new password for ANOTHER user (PATCH /users/:id { password }). The backend then revokes that user's
 * sessions and forces them to choose their own password at the next sign-in (mustChangePassword).
 */
export function ResetPasswordDialog({ user, open, onOpenChange }) {
  const { t } = useTranslation()
  const update = useUpdateUser()
  const [serverError, setServerError] = useState(null)

  const {
    register,
    handleSubmit,
    reset,
    setError,
    control,
    formState: { errors },
  } = useForm({ resolver: zodResolver(adminPasswordSchema), defaultValues: { password: '', confirm: '' } })
  const password = useWatch({ control, name: 'password' }) // drives the live password checklist

  useEffect(() => {
    if (open) reset({ password: '', confirm: '' })
  }, [open, reset])

  if (!user) return null

  const setOpen = (next) => {
    if (!next) setServerError(null) // do not show an old error when the dialog is opened again
    onOpenChange(next)
  }

  const onSubmit = ({ password }) => {
    setServerError(null)
    update.mutate(
      { id: user.id, body: { password } },
      {
        onSuccess: () => {
          toast.success(t('users.passwordResetToast', { name: user.name }))
          setOpen(false)
        },
        onError: (error) => {
          if (!applyServerFieldErrors(error, setError, ['password'])) setServerError(getErrorMessage(error))
        },
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !update.isPending && setOpen(next)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('users.resetPasswordTitle')}</DialogTitle>
          <DialogDescription>{t('users.resetPasswordDescription', { name: user.name })}</DialogDescription>
        </DialogHeader>

        <Alert variant="warning">{t('users.resetPasswordWarning')}</Alert>
        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="reset-password-form" onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
          <Field label={t('auth.newPassword')} error={errors.password} required>
            {(props) => <PasswordInput {...props} {...register('password')} autoComplete="new-password" />}
          </Field>
          <PasswordRules value={password} />
          <Field label={t('auth.confirmPassword')} error={errors.confirm} required>
            {(props) => <PasswordInput {...props} {...register('confirm')} autoComplete="new-password" />}
          </Field>
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={update.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="reset-password-form" disabled={update.isPending}>
            {update.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t('users.resetPasswordAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import { ArrowLeft, Loader2 } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { Field } from '@/components/common/Field'
import { PasswordInput } from '@/components/common/PasswordInput'
import { PasswordRules } from '@/components/common/PasswordRules'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { resetPasswordSchema } from '@/features/auth/schemas'
import * as authService from '@/services/auth.service'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'

export default function ResetPasswordPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const tokenFromLink = params.get('token') ?? ''
  const [serverError, setServerError] = useState(null)

  const {
    register,
    handleSubmit,
    setError,
    control,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(resetPasswordSchema),
    defaultValues: { token: tokenFromLink, password: '', confirm: '' },
  })
  const password = useWatch({ control, name: 'password' }) // drives the live password checklist

  const reset = useMutation({
    mutationFn: authService.resetPassword,
    onSuccess: () => navigate('/login', { replace: true, state: { notice: 'passwordReset' } }),
    onError: (error) => {
      if (!applyServerFieldErrors(error, setError, ['password', 'token'])) setServerError(getErrorMessage(error))
    },
  })

  const onSubmit = ({ token, password }) => {
    setServerError(null)
    reset.mutate({ token, password })
  }

  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">{t('auth.resetTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('auth.resetSubtitle')}</p>
      </div>

      <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5">
        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        {/* Link without ?token= (a mail that only carries a reset code): the code is typed here. */}
        {!tokenFromLink && (
          <Field label={t('auth.resetCode')} error={errors.token} hint={t('auth.resetCodeHint')} required>
            {(props) => <Input {...props} {...register('token')} dir="ltr" autoComplete="one-time-code" className="font-mono text-start rtl:text-right" />}
          </Field>
        )}

        <Field label={t('auth.newPassword')} error={errors.password} required>
          {(props) => <PasswordInput {...props} {...register('password')} autoComplete="new-password" />}
        </Field>
        <PasswordRules value={password} />

        <Field label={t('auth.confirmPassword')} error={errors.confirm} required>
          {(props) => <PasswordInput {...props} {...register('confirm')} autoComplete="new-password" />}
        </Field>

        <Button type="submit" size="lg" className="w-full" disabled={reset.isPending}>
          {reset.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
          {t('auth.resetSubmit')}
        </Button>
      </form>

      <Link
        to="/login"
        className="inline-flex items-center gap-2 rounded text-sm font-medium text-brand hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ArrowLeft className="rtl-flip size-4" aria-hidden="true" />
        {t('auth.backToLogin')}
      </Link>
    </div>
  )
}

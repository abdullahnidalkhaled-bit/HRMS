import { useState } from 'react'
import { Link } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import { ArrowLeft, Loader2, MailCheck } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { Field } from '@/components/common/Field'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { forgotPasswordSchema } from '@/features/auth/schemas'
import * as authService from '@/services/auth.service'
import { getErrorMessage } from '@/utils/errors'

export default function ForgotPasswordPage() {
  const { t } = useTranslation()
  const [sentTo, setSentTo] = useState(null)

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({ resolver: zodResolver(forgotPasswordSchema), defaultValues: { email: '' } })

  const request = useMutation({
    mutationFn: authService.forgotPassword,
    onSuccess: (_data, variables) => setSentTo(variables.email),
  })

  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">{t('auth.forgotTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('auth.forgotSubtitle')}</p>
      </div>

      {sentTo ? (
        <div className="space-y-5">
          <div className="flex flex-col items-center gap-3 rounded-xl border bg-card p-6 text-center shadow-card">
            <div className="flex size-12 items-center justify-center rounded-full bg-teal-soft text-teal">
              <MailCheck className="size-6" aria-hidden="true" />
            </div>
            {/* The backend answers the same way whether or not the address has an account (no account enumeration). */}
            <p className="text-sm text-foreground">{t('auth.forgotSent', { email: sentTo })}</p>
            <p className="text-xs text-muted-foreground">{t('auth.forgotSentHelp')}</p>
          </div>
          <Button variant="outline" className="w-full" onClick={() => setSentTo(null)}>
            {t('auth.forgotTryAnother')}
          </Button>
        </div>
      ) : (
        <form onSubmit={handleSubmit((values) => request.mutate(values))} noValidate className="space-y-5">
          {request.isError && <Alert variant="destructive">{getErrorMessage(request.error)}</Alert>}

          <Field label={t('auth.email')} error={errors.email} required>
            {(props) => (
              <Input
                {...props}
                {...register('email')}
                type="email"
                dir="ltr"
                autoComplete="email"
                inputMode="email"
                placeholder="name@company.com"
                className="text-start rtl:text-right"
              />
            )}
          </Field>

          <Button type="submit" size="lg" className="w-full" disabled={request.isPending}>
            {request.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t('auth.sendResetLink')}
          </Button>
        </form>
      )}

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

import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2, LogIn } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { Field } from '@/components/common/Field'
import { PasswordInput } from '@/components/common/PasswordInput'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useAuth } from '@/contexts/AuthContext'
import { loginSchema } from '@/features/auth/schemas'
import { useCountdown } from '@/hooks/useCountdown'
import { getErrorMessage } from '@/utils/errors'
import { formatNumber } from '@/utils/format'
import { useLocale } from '@/contexts/LocaleContext'

const NOTICES = {
  expired: { variant: 'info', key: 'auth.notice.expired' },
  passwordChanged: { variant: 'success', key: 'auth.notice.passwordChanged' },
  passwordReset: { variant: 'success', key: 'auth.notice.passwordReset' },
}

export default function LoginPage() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { login, endedReason } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [serverError, setServerError] = useState(null)
  const cooldown = useCountdown()

  const {
    register,
    handleSubmit,
    setFocus,
    formState: { errors, isSubmitting },
  } = useForm({ resolver: zodResolver(loginSchema), defaultValues: { email: '', password: '' } })

  useEffect(() => setFocus('email'), [setFocus])

  const notice = NOTICES[location.state?.notice] ?? NOTICES[endedReason]

  const onSubmit = async (values) => {
    setServerError(null)
    try {
      await login(values)
      navigate(location.state?.from?.pathname ?? '/', { replace: true })
    } catch (error) {
      // 429: the backend says when to try again (Retry-After). A live countdown replaces the static wording and keeps
      // the button disabled instead of letting the user hammer it.
      if (error.status === 429 && error.retryAfter) {
        cooldown.start(error.retryAfter)
        setServerError(t('errors.TOO_MANY_REQUESTS'))
      } else {
        setServerError(getErrorMessage(error))
      }
    }
  }

  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">{t('auth.loginTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('auth.loginSubtitle')}</p>
      </div>

      {notice && !serverError && <Alert variant={notice.variant}>{t(notice.key)}</Alert>}
      {serverError && (
        <Alert variant="destructive">
          {serverError}
          {cooldown.active && (
            <p className="mt-1 font-medium text-foreground">
              {t('auth.retryIn', { seconds: formatNumber(cooldown.remaining, lang) })}
            </p>
          )}
        </Alert>
      )}

      <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5">
        <Field label={t('auth.email')} error={errors.email} required>
          {(props) => (
            <Input
              {...props}
              {...register('email')}
              type="email"
              dir="ltr"
              autoComplete="username"
              inputMode="email"
              placeholder="name@company.com"
              className="text-start rtl:text-right"
            />
          )}
        </Field>

        <Field label={t('auth.password')} error={errors.password} required>
          {(props) => <PasswordInput {...props} {...register('password')} autoComplete="current-password" />}
        </Field>

        <div className="flex justify-end">
          <Link
            to="/forgot-password"
            className="rounded text-sm font-medium text-brand hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {t('auth.forgotPassword')}
          </Link>
        </div>

        <Button type="submit" size="lg" className="w-full" disabled={isSubmitting || cooldown.active}>
          {isSubmitting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <LogIn className="rtl-flip size-4" aria-hidden="true" />}
          {isSubmitting ? t('auth.signingIn') : t('auth.signIn')}
        </Button>
      </form>
    </div>
  )
}

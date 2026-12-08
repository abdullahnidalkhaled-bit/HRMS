import { useEffect, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ActiveBadge, RoleBadge } from '@/components/common/Badges'
import { Field } from '@/components/common/Field'
import { PageHeader } from '@/components/common/PageHeader'
import { PasswordInput } from '@/components/common/PasswordInput'
import { PasswordRules } from '@/components/common/PasswordRules'
import { ErrorState } from '@/components/common/States'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useAuth } from '@/contexts/AuthContext'
import { useLocale } from '@/contexts/LocaleContext'
import { changePasswordSchema } from '@/features/auth/schemas'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { useUpdateUser, useUser } from '@/features/users/hooks'
import { profileSchema } from '@/features/users/schemas'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'
import { formatDateTime } from '@/utils/format'
import { unitPath } from '@/utils/tree'

function AccountTab({ profile }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { updateUser } = useAuth()
  const units = useUnitDirectory()
  const update = useUpdateUser()
  const [serverError, setServerError] = useState(null)

  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors, isDirty },
  } = useForm({ resolver: zodResolver(profileSchema), defaultValues: { name: profile.name } })

  useEffect(() => reset({ name: profile.name }), [profile.name, reset])

  const unit = units.byId.get(profile.orgUnitId)

  const onSubmit = ({ name }) => {
    setServerError(null)
    update.mutate(
      { id: profile.id, body: { name } },
      {
        onSuccess: (saved) => {
          updateUser({ name: saved.name })
          toast.success(t('profile.savedToast'))
        },
        onError: (error) => {
          if (!applyServerFieldErrors(error, setError, ['name'])) setServerError(getErrorMessage(error))
        },
      },
    )
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5 rounded-xl border bg-card p-5 shadow-card">
        <h2 className="text-base font-semibold">{t('profile.personalInfo')}</h2>
        {serverError && <Alert variant="destructive">{serverError}</Alert>}
        <Field label={t('users.fullName')} error={errors.name} required>
          {(props) => <Input {...props} {...register('name')} maxLength={100} autoComplete="name" />}
        </Field>
        <Field label={t('auth.email')} hint={t('profile.emailHint')}>
          {(props) => <Input {...props} value={profile.email} readOnly dir="ltr" className="bg-muted/50 text-start rtl:text-right" />}
        </Field>
        <Button type="submit" disabled={update.isPending || !isDirty}>
          {update.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
          {t('common.saveChanges')}
        </Button>
      </form>

      <section className="space-y-4 rounded-xl border bg-card p-5 shadow-card" aria-labelledby="account-info-title">
        <h2 id="account-info-title" className="text-base font-semibold">
          {t('profile.accountInfo')}
        </h2>
        <dl className="space-y-4 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">{t('common.role')}</dt>
            <dd className="mt-1">
              <RoleBadge role={profile.role} />
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('common.status')}</dt>
            <dd className="mt-1">
              <ActiveBadge active={profile.isActive} />
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('users.orgUnit')}</dt>
            <dd className="mt-1 font-medium">{unit ? unitPath(unit) : profile.orgUnitId ? '…' : t('common.noUnit')}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('profile.memberSince')}</dt>
            <dd className="mt-1 font-medium">{formatDateTime(profile.createdAt, lang)}</dd>
          </div>
        </dl>
      </section>
    </div>
  )
}

function SecurityTab({ profile }) {
  const { t } = useTranslation()
  const { endSession } = useAuth()
  const update = useUpdateUser()
  const [serverError, setServerError] = useState(null)

  const {
    register,
    handleSubmit,
    setError,
    control,
    formState: { errors },
  } = useForm({ resolver: zodResolver(changePasswordSchema), defaultValues: { currentPassword: '', password: '', confirm: '' } })
  const password = useWatch({ control, name: 'password' }) // drives the live password checklist

  const change = useMutation({
    mutationFn: ({ currentPassword, password }) => update.mutateAsync({ id: profile.id, body: { currentPassword, password } }),
    // The backend revokes every token of the user when the password changes: this session is over, sign in again.
    onSuccess: () => endSession('passwordChanged'),
    onError: (error) => {
      if (error.code === 'INVALID_CURRENT_PASSWORD') setError('currentPassword', { message: 'validation.currentPasswordWrong' })
      else if (!applyServerFieldErrors(error, setError, ['password', 'currentPassword'])) setServerError(getErrorMessage(error))
    },
  })

  return (
    <form
      onSubmit={handleSubmit((values) => {
        setServerError(null)
        change.mutate(values)
      })}
      noValidate
      className="max-w-xl space-y-5 rounded-xl border bg-card p-5 shadow-card"
    >
      <div>
        <h2 className="text-base font-semibold">{t('profile.changePassword')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('profile.changePasswordText')}</p>
      </div>
      <Alert variant="info">{t('profile.changePasswordNotice')}</Alert>
      {serverError && <Alert variant="destructive">{serverError}</Alert>}

      <Field label={t('profile.currentPassword')} error={errors.currentPassword} required>
        {(props) => <PasswordInput {...props} {...register('currentPassword')} autoComplete="current-password" />}
      </Field>
      <Field label={t('auth.newPassword')} error={errors.password} required>
        {(props) => <PasswordInput {...props} {...register('password')} autoComplete="new-password" />}
      </Field>
      <PasswordRules value={password} />
      <Field label={t('auth.confirmPassword')} error={errors.confirm} required>
        {(props) => <PasswordInput {...props} {...register('confirm')} autoComplete="new-password" />}
      </Field>

      <Button type="submit" disabled={change.isPending}>
        {change.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
        {t('profile.changePassword')}
      </Button>
    </form>
  )
}

export default function ProfilePage() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const query = useUser(user.id)

  return (
    <>
      <PageHeader
        leading={<UserAvatar name={user.name} seed={user.id} className="size-14 text-lg" />}
        title={user.name}
        description={<span className="ltr-isolate">{user.email}</span>}
      />

      {query.isLoading ? (
        <Skeleton className="h-72 w-full rounded-xl" />
      ) : query.isError ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      ) : (
        <Tabs defaultValue="account" className="space-y-5">
          <TabsList>
            <TabsTrigger value="account">{t('profile.account')}</TabsTrigger>
            <TabsTrigger value="security">{t('profile.security')}</TabsTrigger>
          </TabsList>
          <TabsContent value="account">
            <AccountTab profile={query.data} />
          </TabsContent>
          <TabsContent value="security">
            <SecurityTab profile={query.data} />
          </TabsContent>
        </Tabs>
      )}
    </>
  )
}

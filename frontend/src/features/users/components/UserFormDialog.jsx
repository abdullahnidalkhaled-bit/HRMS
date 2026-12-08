import { useEffect, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { Controller, useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Field } from '@/components/common/Field'
import { PasswordInput } from '@/components/common/PasswordInput'
import { PasswordRules } from '@/components/common/PasswordRules'
import { SimpleSelect } from '@/components/common/SimpleSelect'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { useAuth } from '@/contexts/AuthContext'
import { UnitSelect } from '@/features/org-units/components/UnitSelect'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { createUserSchema, editUserSchema } from '@/features/users/schemas'
import { useCreateUser, useUpdateUser } from '@/features/users/hooks'
import { ROLES } from '@/utils/permissions'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'

const FIELDS = ['name', 'email', 'password', 'role', 'orgUnitId', 'isActive']

const blank = { name: '', email: '', password: '', role: 'EMPLOYEE', orgUnitId: '', isActive: true }

/**
 * Create (POST /users) or edit (PATCH /users/:id) a user. ADMIN only.
 * Editing sends only the fields that changed. An administrator cannot change their OWN role or status (the backend answers
 * 400 INVALID_OPERATION), so those controls are disabled when editing yourself.
 */
export function UserFormDialog({ open, onOpenChange, user }) {
  const { t } = useTranslation()
  const { user: me } = useAuth()
  const units = useUnitDirectory()
  const create = useCreateUser()
  const update = useUpdateUser()
  const [serverError, setServerError] = useState(null)

  const isEdit = Boolean(user)
  const isSelf = isEdit && user.id === me.id
  const pending = create.isPending || update.isPending

  const {
    register,
    control,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(isEdit ? editUserSchema : createUserSchema), defaultValues: blank })
  const password = useWatch({ control, name: 'password' }) // drives the live password checklist

  useEffect(() => {
    if (!open) return
    reset(
      user
        ? { name: user.name, email: user.email, password: '', role: user.role, orgUnitId: user.orgUnitId ?? '', isActive: user.isActive }
        : blank,
    )
  }, [open, user, reset])

  const setOpen = (next) => {
    if (!next) setServerError(null) // do not show an old error when the dialog is opened again
    onOpenChange(next)
  }

  const handleError = (error) => {
    if (error.status === 409 && error.code === 'CONFLICT') setError('email', { message: 'validation.emailTaken' })
    else if (error.code === 'INVALID_ORG_UNIT') setError('orgUnitId', { message: 'validation.unitMissing' })
    else if (!applyServerFieldErrors(error, setError, FIELDS)) setServerError(getErrorMessage(error))
  }

  const onSubmit = (values) => {
    setServerError(null)

    if (!isEdit) {
      create.mutate(
        { name: values.name, email: values.email, password: values.password, role: values.role, orgUnitId: values.orgUnitId || null },
        {
          onSuccess: () => {
            toast.success(t('users.createdToast', { name: values.name }))
            setOpen(false)
          },
          onError: handleError,
        },
      )
      return
    }

    const body = {}
    if (values.name !== user.name) body.name = values.name
    if (values.email !== user.email) body.email = values.email
    if (!isSelf && values.role !== user.role) body.role = values.role
    if (!isSelf && values.isActive !== user.isActive) body.isActive = values.isActive
    if ((values.orgUnitId || null) !== user.orgUnitId) body.orgUnitId = values.orgUnitId || null

    if (Object.keys(body).length === 0) {
      setOpen(false)
      return
    }
    update.mutate(
      { id: user.id, body },
      {
        onSuccess: () => {
          toast.success(t('users.updatedToast', { name: values.name }))
          setOpen(false)
        },
        onError: handleError,
      },
    )
  }

  const roleOptions = ROLES.map((role) => ({ value: role, label: t(`roles.${role}`) }))

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? t('users.editTitle') : t('users.createTitle')}</DialogTitle>
          <DialogDescription>{isEdit ? t('users.editDescription', { name: user.name }) : t('users.createDescription')}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="user-form" onSubmit={handleSubmit(onSubmit)} noValidate className="grid gap-4 sm:grid-cols-2">
          <Field label={t('users.fullName')} error={errors.name} required className="sm:col-span-2">
            {(props) => <Input {...props} {...register('name')} autoComplete="off" maxLength={100} />}
          </Field>

          <Field label={t('auth.email')} error={errors.email} required className="sm:col-span-2">
            {(props) => <Input {...props} {...register('email')} type="email" dir="ltr" autoComplete="off" className="text-start rtl:text-right" />}
          </Field>

          {!isEdit && (
            <div className="space-y-3 sm:col-span-2">
              <Field label={t('users.initialPassword')} error={errors.password} hint={t('users.initialPasswordHint')} required>
                {(props) => <PasswordInput {...props} {...register('password')} autoComplete="new-password" />}
              </Field>
              <PasswordRules value={password} />
            </div>
          )}

          <Field label={t('common.role')} error={errors.role} hint={isSelf ? t('users.selfRoleHint') : undefined} required>
            {(props) => (
              <Controller
                control={control}
                name="role"
                render={({ field }) => <SimpleSelect {...props} value={field.value} onChange={field.onChange} options={roleOptions} disabled={isSelf} />}
              />
            )}
          </Field>

          <Field label={t('users.orgUnit')} error={errors.orgUnitId}>
            {(props) => (
              <Controller
                control={control}
                name="orgUnitId"
                render={({ field }) => (
                  <UnitSelect {...props} units={units.flat} value={field.value} onChange={field.onChange} emptyLabel={t('common.noUnit')} />
                )}
              />
            )}
          </Field>

          {isEdit && (
            <div className="flex items-center justify-between gap-4 rounded-lg border p-3 sm:col-span-2">
              <div className="space-y-0.5">
                <p id="active-label" className="text-sm font-medium">
                  {t('users.accountActive')}
                </p>
                <p className="text-xs text-muted-foreground">{isSelf ? t('users.selfStatusHint') : t('users.accountActiveHint')}</p>
              </div>
              <Controller
                control={control}
                name="isActive"
                render={({ field }) => <Switch aria-labelledby="active-label" checked={field.value} onCheckedChange={field.onChange} disabled={isSelf} />}
              />
            </div>
          )}
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="user-form" disabled={pending}>
            {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {isEdit ? t('common.saveChanges') : t('users.createAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

import { useEffect, useMemo, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { Controller, useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { RoleBadge } from '@/components/common/Badges'
import { Field } from '@/components/common/Field'
import { PasswordInput } from '@/components/common/PasswordInput'
import { PasswordRules } from '@/components/common/PasswordRules'
import { SimpleSelect } from '@/components/common/SimpleSelect'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useAuth } from '@/contexts/AuthContext'
import { UnitName } from '@/features/org-units/components/UnitName'
import { UnitSelect } from '@/features/org-units/components/UnitSelect'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { OrganizationSelect } from '@/features/organizations/components/OrganizationSelect'
import { useOrganizationDirectory } from '@/features/organizations/hooks'
import { buildCreateUserPayload, buildUpdateUserPayload } from '@/features/users/payloads'
import { createUserSchema, editUserSchema } from '@/features/users/schemas'
import { useCreateUser, useUpdateUser } from '@/features/users/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'
import { creatableRoles, roleHasUnit, switchableRoles } from '@/utils/permissions'

const FIELDS = ['name', 'email', 'password', 'role', 'orgUnitId', 'organizationId']

const blank = { name: '', email: '', password: '', role: 'EMPLOYEE', orgUnitId: '', organizationId: '' }

/**
 * Create (POST /users) or edit (PATCH /users/:id) an account. SUPER_ADMIN and ADMIN only.
 *
 * Create: the roles offered are the ones the actor may create (an ADMIN: MANAGER, EMPLOYEE; a SUPER_ADMIN also ADMIN). A MANAGER or EMPLOYEE
 * is placed in a unit (their first placement; the backend records it); an ADMIN belongs to an Organization and to no unit. A SUPER_ADMIN has
 * no Organization of their own, so they choose one - it decides which units are offered.
 *
 * Edit: name, e-mail and (MANAGER <-> EMPLOYEE) role. The unit is shown and NOT editable here: it changes through "Transfer" (EMPLOYEE) or
 * "Assign to a unit" (MANAGER), which record who, when and why. An administrator cannot change their own role (the backend answers 400).
 */
export function UserFormDialog({ open, onOpenChange, user, defaultOrganizationId = '', defaultRole }) {
  const { t } = useTranslation()
  const { user: me } = useAuth()
  const { role: actorRole, isSuperAdmin } = usePermissions()
  const create = useCreateUser()
  const update = useUpdateUser()
  const [serverError, setServerError] = useState(null)

  const isEdit = Boolean(user)
  const isSelf = isEdit && user.id === me.id
  const pending = create.isPending || update.isPending
  const roleChoices = isEdit ? switchableRoles(user.role) : creatableRoles(actorRole)

  const schema = useMemo(() => (isEdit ? editUserSchema(user.role) : createUserSchema(actorRole)), [isEdit, user, actorRole])
  const {
    register,
    control,
    handleSubmit,
    reset,
    setError,
    setValue,
    formState: { errors },
  } = useForm({ resolver: zodResolver(schema), defaultValues: blank })
  const password = useWatch({ control, name: 'password' }) // drives the live password checklist
  const role = useWatch({ control, name: 'role' })
  const organizationId = useWatch({ control, name: 'organizationId' })

  // A SUPER_ADMIN names the Organization; the units offered are that Organization's. Everybody else gets their own tree.
  const organizations = useOrganizationDirectory({ enabled: open && !isEdit && isSuperAdmin })
  const needsUnit = !isEdit && roleHasUnit(role)
  const units = useUnitDirectory(isSuperAdmin ? organizationId || undefined : undefined, {
    enabled: open && needsUnit && (!isSuperAdmin || Boolean(organizationId)),
  })
  const editUnits = useUnitDirectory(isSuperAdmin ? user?.organizationId : undefined, { enabled: open && isEdit && roleHasUnit(user?.role) })

  useEffect(() => {
    if (!open) return
    reset(
      user
        ? { ...blank, name: user.name, email: user.email, role: user.role }
        : {
            ...blank,
            role: defaultRole && creatableRoles(actorRole).includes(defaultRole) ? defaultRole : (creatableRoles(actorRole).at(-1) ?? 'EMPLOYEE'),
            organizationId: defaultOrganizationId,
          },
    )
  }, [open, user, actorRole, defaultOrganizationId, defaultRole, reset])

  const setOpen = (next) => {
    if (!next) setServerError(null) // do not show an old error when the dialog is opened again
    onOpenChange(next)
  }

  const handleError = (error) => {
    if (error.status === 409 && error.code === 'CONFLICT') setError('email', { message: 'validation.emailTaken' })
    else if (error.code === 'INVALID_ORG_UNIT') setError('orgUnitId', { message: 'validation.unitMissing' })
    else if (error.code === 'INVALID_ORGANIZATION') setError('organizationId', { message: 'validation.organizationMissing' })
    else if (!applyServerFieldErrors(error, setError, FIELDS)) setServerError(getErrorMessage(error))
  }

  const onSubmit = (values) => {
    setServerError(null)

    if (!isEdit) {
      create.mutate(buildCreateUserPayload(values), {
        onSuccess: (created) => {
          toast.success(t(created.mustChangePassword ? 'users.createdAdminToast' : 'users.createdToast', { name: values.name }))
          setOpen(false)
        },
        onError: handleError,
      })
      return
    }

    const body = buildUpdateUserPayload(user, values, { isSelf })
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

  const roleOptions = roleChoices.map((value) => ({ value, label: t(`roles.${value}`) }))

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

          {roleChoices.length > 1 ? (
            <Field label={t('common.role')} error={errors.role} hint={isSelf ? t('users.selfRoleHint') : undefined} required>
              {(props) => (
                <Controller
                  control={control}
                  name="role"
                  render={({ field }) => (
                    <SimpleSelect
                      {...props}
                      value={field.value}
                      onChange={(next) => {
                        field.onChange(next)
                        if (!roleHasUnit(next)) setValue('orgUnitId', '') // an ADMIN has no unit
                      }}
                      options={roleOptions}
                      disabled={isSelf}
                    />
                  )}
                />
              )}
            </Field>
          ) : (
            <div className="grid gap-1.5">
              <span className="text-sm font-medium">{t('common.role')}</span>
              <div>
                <RoleBadge role={isEdit ? user.role : role} />
              </div>
              {isEdit && user.role === 'ADMIN' && <p className="text-xs text-muted-foreground">{t('users.adminRoleFixed')}</p>}
            </div>
          )}

          {/* ---- create: where the account belongs ---- */}
          {!isEdit && isSuperAdmin && (
            <Field label={t('users.organization')} error={errors.organizationId} hint={role === 'ADMIN' ? t('users.organizationHintAdmin') : t('users.organizationHintUnit')} required>
              {(props) => (
                <Controller
                  control={control}
                  name="organizationId"
                  render={({ field }) => (
                    <OrganizationSelect
                      {...props}
                      organizations={organizations.items}
                      value={field.value}
                      onChange={(next) => {
                        field.onChange(next)
                        setValue('orgUnitId', '') // the units belong to the Organization: a unit of another one would be refused
                      }}
                      placeholder={organizations.isLoading ? t('common.loading') : t('users.chooseOrganization')}
                    />
                  )}
                />
              )}
            </Field>
          )}

          {needsUnit && (
            <Field label={t('users.orgUnit')} error={errors.orgUnitId} hint={isSuperAdmin && !organizationId ? t('users.chooseOrganizationFirst') : undefined} required>
              {(props) => (
                <Controller
                  control={control}
                  name="orgUnitId"
                  render={({ field }) => (
                    <UnitSelect
                      {...props}
                      units={units.flat}
                      value={field.value}
                      onChange={field.onChange}
                      disabled={isSuperAdmin && !organizationId}
                      placeholder={units.isLoading ? t('common.loading') : t('users.chooseUnit')}
                    />
                  )}
                />
              )}
            </Field>
          )}

          {!isEdit && role === 'ADMIN' && <p className="text-sm text-muted-foreground sm:col-span-2">{t('users.adminHasNoUnit')}</p>}

          {/* ---- edit: where the account is now (read only: a transfer / an assignment changes it) ---- */}
          {isEdit && (
            <div className="grid gap-1.5 sm:col-span-2">
              <span className="text-sm font-medium">{t('users.orgUnit')}</span>
              <p className="text-sm">
                <UnitName unitId={user.orgUnitId} role={user.role} unitsById={editUnits.byId} loading={editUnits.isLoading} />
              </p>
              {roleHasUnit(user.role) && <p className="text-xs text-muted-foreground">{t(user.role === 'MANAGER' ? 'users.unitChangesByAssignment' : 'users.unitChangesByTransfer')}</p>}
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

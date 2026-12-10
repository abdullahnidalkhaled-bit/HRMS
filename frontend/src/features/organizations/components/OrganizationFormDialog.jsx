import { useEffect, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { z } from 'zod'
import { Field } from '@/components/common/Field'
import { PasswordInput } from '@/components/common/PasswordInput'
import { PasswordRules } from '@/components/common/PasswordRules'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useCreateOrganization, useUpdateOrganization } from '@/features/organizations/hooks'
import { getErrorMessage } from '@/utils/errors'
import { emailField, nameField, organizationNameField, passwordField, unitNameField } from '@/utils/schemas'

// POST /api/organizations { name, unitName, admin: { name, email, password } }: the Organization, its first (root) unit and its first
// ADMIN are created together or not at all. The backend names the failing field "admin.email" etc.; the form calls them adminEmail...
const createSchema = z.object({
  name: organizationNameField,
  unitName: unitNameField,
  adminName: nameField,
  adminEmail: emailField,
  adminPassword: passwordField,
})
const editSchema = z.object({ name: organizationNameField })

const SERVER_FIELDS = { name: 'name', unitName: 'unitName', 'admin.name': 'adminName', 'admin.email': 'adminEmail', 'admin.password': 'adminPassword' }

/** Create (POST /organizations) or rename (PATCH /organizations/:id { name }) an Organization. SUPER_ADMIN only. */
export function OrganizationFormDialog({ open, onOpenChange, organization, onSaved }) {
  const { t } = useTranslation()
  const create = useCreateOrganization()
  const update = useUpdateOrganization()
  const [serverError, setServerError] = useState(null)
  const isEdit = Boolean(organization)
  const pending = create.isPending || update.isPending

  const {
    register,
    control,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(isEdit ? editSchema : createSchema),
    defaultValues: { name: '', unitName: '', adminName: '', adminEmail: '', adminPassword: '' },
  })
  const password = useWatch({ control, name: 'adminPassword' })

  useEffect(() => {
    if (open) reset({ name: organization?.name ?? '', unitName: '', adminName: '', adminEmail: '', adminPassword: '' })
  }, [open, organization, reset])

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const handleError = (error) => {
    if (error.status === 409 && error.code === 'CONFLICT') {
      setError('adminEmail', { message: 'validation.emailTaken' }) // nothing was created: the whole request is one transaction
      return
    }
    if (error.code === 'VALIDATION_ERROR' && Array.isArray(error.details)) {
      let applied = false
      for (const { field, message } of error.details) {
        if (SERVER_FIELDS[field]) {
          setError(SERVER_FIELDS[field], { type: 'server', message })
          applied = true
        }
      }
      if (applied) return
    }
    setServerError(getErrorMessage(error))
  }

  const onSubmit = (values) => {
    if (pending) return
    setServerError(null)

    if (!isEdit) {
      create.mutate(
        { name: values.name, unitName: values.unitName, admin: { name: values.adminName, email: values.adminEmail, password: values.adminPassword } },
        {
          onSuccess: (created) => {
            toast.success(t('organizations.createdToast', { name: created.name, admin: created.admin.name }))
            onSaved?.(created)
            setOpen(false)
          },
          onError: handleError,
        },
      )
      return
    }

    if (values.name === organization.name) {
      setOpen(false)
      return
    }
    update.mutate(
      { id: organization.id, body: { name: values.name } },
      {
        onSuccess: (saved) => {
          toast.success(t('organizations.renamedToast', { name: saved.name }))
          onSaved?.(saved)
          setOpen(false)
        },
        onError: handleError,
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? t('organizations.editTitle') : t('organizations.createTitle')}</DialogTitle>
          <DialogDescription>{isEdit ? t('organizations.editDescription') : t('organizations.createDescription')}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="organization-form" onSubmit={handleSubmit(onSubmit)} noValidate className="grid gap-4 sm:grid-cols-2">
          <Field label={t('organizations.name')} error={errors.name} required className="sm:col-span-2">
            {(props) => <Input {...props} {...register('name')} maxLength={100} autoComplete="off" />}
          </Field>

          {!isEdit && (
            <>
              <Field label={t('organizations.firstUnit')} error={errors.unitName} hint={t('organizations.firstUnitHint')} required className="sm:col-span-2">
                {(props) => <Input {...props} {...register('unitName')} maxLength={100} autoComplete="off" />}
              </Field>

              <fieldset className="grid gap-4 rounded-lg border p-4 sm:col-span-2 sm:grid-cols-2">
                <legend className="px-1 text-sm font-semibold">{t('organizations.firstAdmin')}</legend>
                <p className="text-xs text-muted-foreground sm:col-span-2">{t('organizations.firstAdminHint')}</p>
                <Field label={t('users.fullName')} error={errors.adminName} required>
                  {(props) => <Input {...props} {...register('adminName')} maxLength={100} autoComplete="off" />}
                </Field>
                <Field label={t('auth.email')} error={errors.adminEmail} required>
                  {(props) => <Input {...props} {...register('adminEmail')} type="email" dir="ltr" autoComplete="off" className="text-start rtl:text-right" />}
                </Field>
                <div className="space-y-3 sm:col-span-2">
                  <Field label={t('users.initialPassword')} error={errors.adminPassword} hint={t('users.initialPasswordHint')} required>
                    {(props) => <PasswordInput {...props} {...register('adminPassword')} autoComplete="new-password" />}
                  </Field>
                  <PasswordRules value={password} />
                </div>
              </fieldset>
            </>
          )}
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="organization-form" disabled={pending}>
            {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {isEdit ? t('common.saveChanges') : t('organizations.createAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

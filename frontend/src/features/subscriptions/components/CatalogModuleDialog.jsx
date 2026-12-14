import { useEffect, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { Controller, useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Field } from '@/components/common/Field'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { SwitchField } from '@/features/subscriptions/components/SwitchField'
import { useUpdateCatalogModule } from '@/features/subscriptions/hooks'
import { catalogModuleSchema, descriptionOrNull } from '@/features/subscriptions/schemas'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'

const SERVER_FIELDS = ['name', 'description', 'isActive']

/**
 * Edits one module of the catalog: PATCH /modules/:code { name?, description?, isActive? } (strict, only what changed is sent). There is no create and no delete: the
 * catalog is managed by releases, and the code never changes. Switching a module off makes it available to nobody, at once.
 */
export function CatalogModuleDialog({ module, open, onOpenChange }) {
  const { t } = useTranslation()
  const update = useUpdateCatalogModule()
  const [serverError, setServerError] = useState(null)
  const {
    register,
    control,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(catalogModuleSchema), defaultValues: { name: '', description: '', isActive: true } })
  const isActive = useWatch({ control, name: 'isActive' })

  useEffect(() => {
    if (open && module) {
      reset({ name: module.name, description: module.description ?? '', isActive: module.isActive })
    }
  }, [open, module, reset])

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const onSubmit = (values) => {
    if (update.isPending) return
    setServerError(null)
    const body = {}
    if (values.name !== module.name) body.name = values.name
    const description = descriptionOrNull(values.description)
    if (description !== (module.description ?? null)) body.description = description
    if (values.isActive !== module.isActive) body.isActive = values.isActive
    if (Object.keys(body).length === 0) {
      setOpen(false)
      return
    }
    update.mutate(
      { code: module.code, body },
      {
        onSuccess: (saved) => {
          toast.success(t('subscriptions.catalog.savedToast', { name: saved.name }))
          setOpen(false)
        },
        onError: (error) => {
          if (!applyServerFieldErrors(error, setError, SERVER_FIELDS)) setServerError(getErrorMessage(error))
        },
      },
    )
  }

  if (!module) return null
  return (
    <Dialog open={open} onOpenChange={(next) => !update.isPending && setOpen(next)}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('subscriptions.catalog.editTitle', { name: module.name })}</DialogTitle>
          <DialogDescription>{t('subscriptions.catalog.editText', { code: module.code })}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="catalog-module-form" onSubmit={handleSubmit(onSubmit)} noValidate className="grid gap-4">
          <Field label={t('subscriptions.catalog.nameLabel')} error={errors.name} required>
            {(props) => <Input {...props} {...register('name')} maxLength={100} autoComplete="off" />}
          </Field>
          <Field label={t('subscriptions.catalog.descriptionLabel')} error={errors.description}>
            {(props) => <Textarea {...props} {...register('description')} rows={3} maxLength={500} />}
          </Field>
          <Controller
            control={control}
            name="isActive"
            render={({ field }) => (
              <SwitchField
                label={t('subscriptions.catalog.activeLabel')}
                hint={t('subscriptions.catalog.activeHint')}
                checked={field.value}
                onCheckedChange={field.onChange}
              />
            )}
          />
          {module.isActive && !isActive && <Alert variant="warning">{t('subscriptions.catalog.inactiveNote')}</Alert>}
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={update.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="catalog-module-form" disabled={update.isPending}>
            {update.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t('common.saveChanges')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

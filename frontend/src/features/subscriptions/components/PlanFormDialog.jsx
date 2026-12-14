import { useEffect, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { Controller, useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Field } from '@/components/common/Field'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { SwitchField } from '@/features/subscriptions/components/SwitchField'
import { useCreatePlan, useModuleCatalog, useUpdatePlan } from '@/features/subscriptions/hooks'
import { createPlanSchema, descriptionOrNull, editPlanSchema } from '@/features/subscriptions/schemas'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'

const CREATE_FIELDS = ['code', 'name', 'description', 'moduleCodes']
const EDIT_FIELDS = ['name', 'description', 'isActive']
// a module that vanished from the offer between the form opening and the request: the field that lists the modules says so, and the catalog is read again
const MODULE_CODES = ['INVALID_MODULE', 'MODULE_INACTIVE']

/**
 * Creates a plan (POST /subscription-plans { code, name, description?, moduleCodes }) or edits one (PATCH /subscription-plans/:id, only what changed). Only ACTIVE catalog
 * modules can be chosen. The code never changes after creation; the modules of an existing plan are switched in the plan's own "Modules" dialog. A plan activates nothing.
 */
export function PlanFormDialog({ open, onOpenChange, plan }) {
  const { t } = useTranslation()
  const isEdit = Boolean(plan)
  const create = useCreatePlan()
  const update = useUpdatePlan()
  const catalog = useModuleCatalog({ enabled: open && !isEdit })
  const [serverError, setServerError] = useState(null)
  const pending = create.isPending || update.isPending
  const offered = (catalog.data?.data ?? []).filter((module) => module.isActive)

  const {
    register,
    control,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(isEdit ? editPlanSchema : createPlanSchema),
    defaultValues: { code: '', name: '', description: '', moduleCodes: [], isActive: true },
  })

  useEffect(() => {
    if (open) {
      reset({ code: '', name: plan?.name ?? '', description: plan?.description ?? '', moduleCodes: [], isActive: plan?.isActive ?? true })
    }
  }, [open, plan, reset])

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const handleError = (error) => {
    if (error.code === 'PLAN_CODE_EXISTS') {
      setError('code', { type: 'server', message: getErrorMessage(error) })
      return
    }
    if (MODULE_CODES.includes(error.code)) {
      setError('moduleCodes', { type: 'server', message: getErrorMessage(error) })
      catalog.refetch()
      return
    }
    if (!applyServerFieldErrors(error, setError, isEdit ? EDIT_FIELDS : CREATE_FIELDS)) setServerError(getErrorMessage(error))
  }

  const onSubmit = (values) => {
    if (pending) return
    setServerError(null)

    if (!isEdit) {
      const description = descriptionOrNull(values.description)
      create.mutate(
        { code: values.code, name: values.name, ...(description ? { description } : {}), moduleCodes: values.moduleCodes },
        {
          onSuccess: (created) => {
            toast.success(t('subscriptions.plans.createdToast', { name: created.name }))
            setOpen(false)
          },
          onError: handleError,
        },
      )
      return
    }

    const body = {}
    if (values.name !== plan.name) body.name = values.name
    const description = descriptionOrNull(values.description)
    if (description !== (plan.description ?? null)) body.description = description
    if (values.isActive !== plan.isActive) body.isActive = values.isActive
    if (Object.keys(body).length === 0) {
      setOpen(false)
      return
    }
    update.mutate(
      { id: plan.id, body },
      {
        onSuccess: (saved) => {
          toast.success(t('subscriptions.plans.updatedToast', { name: saved.name }))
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
          <DialogTitle>{isEdit ? t('subscriptions.plans.editTitle', { name: plan.name }) : t('subscriptions.plans.createTitle')}</DialogTitle>
          <DialogDescription>{isEdit ? t('subscriptions.plans.editText', { code: plan.code }) : t('subscriptions.plans.createText')}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="plan-form" onSubmit={handleSubmit(onSubmit)} noValidate className="grid gap-4">
          {!isEdit && (
            <Field label={t('subscriptions.plans.codeLabel')} hint={t('subscriptions.plans.codeHint')} error={errors.code} required>
              {(props) => <Input {...props} {...register('code')} maxLength={64} dir="ltr" autoComplete="off" className="text-start font-mono rtl:text-right" />}
            </Field>
          )}
          <Field label={t('subscriptions.plans.nameLabel')} error={errors.name} required>
            {(props) => <Input {...props} {...register('name')} maxLength={100} autoComplete="off" />}
          </Field>
          <Field label={t('subscriptions.plans.descriptionLabel')} error={errors.description}>
            {(props) => <Textarea {...props} {...register('description')} rows={3} maxLength={500} />}
          </Field>

          {!isEdit && (
            <Field label={t('subscriptions.plans.modulesLabel')} hint={t('subscriptions.plans.modulesHint')} error={errors.moduleCodes}>
              {(props) =>
                catalog.isPending ? (
                  <Skeleton className="h-16 w-full" />
                ) : offered.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('subscriptions.plans.noOfferedModules')}</p>
                ) : (
                  <Controller
                    control={control}
                    name="moduleCodes"
                    render={({ field }) => (
                      <div {...props} role="group" className="grid gap-2 rounded-lg border p-3">
                        {offered.map((module) => {
                          const checked = field.value.includes(module.code)
                          return (
                            <div key={module.code} className="flex items-center gap-2">
                              <Checkbox
                                id={`plan-module-${module.code}`}
                                checked={checked}
                                onCheckedChange={(next) => field.onChange(next ? [...field.value, module.code] : field.value.filter((code) => code !== module.code))}
                              />
                              <Label htmlFor={`plan-module-${module.code}`} className="font-normal">
                                {module.name} <span className="ltr-isolate text-xs text-muted-foreground">({module.code})</span>
                              </Label>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  />
                )
              }
            </Field>
          )}

          {isEdit && (
            <Controller
              control={control}
              name="isActive"
              render={({ field }) => (
                <SwitchField
                  label={t('subscriptions.plans.activeLabel')}
                  hint={t('subscriptions.plans.activeHint')}
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
          )}
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="plan-form" disabled={pending}>
            {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {isEdit ? t('common.saveChanges') : t('subscriptions.plans.createAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

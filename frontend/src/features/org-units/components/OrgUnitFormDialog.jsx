import { useEffect, useMemo, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { Controller, useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { z } from 'zod'
import { Field } from '@/components/common/Field'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { UnitSelect } from '@/features/org-units/components/UnitSelect'
import { useCreateOrgUnit, useUpdateOrgUnit } from '@/features/org-units/hooks'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'
import { unitNameField } from '@/utils/schemas'
import { findNode, subtreeIds } from '@/utils/tree'

const schema = z.object({ name: unitNameField, parentId: z.string() })

/**
 * Create (POST /org-units) or edit (PATCH /org-units/:id, rename and/or move) a unit. SUPER_ADMIN and ADMIN.
 * A ROOT unit belongs to an Organization. An ADMIN's is their own (never sent); a SUPER_ADMIN has none, so the page passes the one they chose
 * (`organizationId`) and it is sent with a new root unit. A child unit takes its parent's Organization, so nothing is sent for it.
 * `parentId` of a new unit starts as the unit it is created under. When editing, the unit itself and everything below it
 * are not offered as parents: the backend refuses a unit as its own parent or under its own descendant (INVALID_HIERARCHY).
 */
export function OrgUnitFormDialog({ open, onOpenChange, unit, defaultParentId = '', organizationId = '', tree, flat, onSaved }) {
  const { t } = useTranslation()
  const create = useCreateOrgUnit()
  const update = useUpdateOrgUnit()
  const [serverError, setServerError] = useState(null)
  const isEdit = Boolean(unit)
  const pending = create.isPending || update.isPending

  const excluded = useMemo(() => {
    if (!unit) return undefined
    const node = findNode(tree, unit.id)
    return new Set(node ? subtreeIds(node) : [unit.id])
  }, [unit, tree])

  const {
    register,
    control,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(schema), defaultValues: { name: '', parentId: '' } })

  useEffect(() => {
    if (!open) return
    reset({ name: unit?.name ?? '', parentId: unit ? (unit.parentId ?? '') : defaultParentId })
  }, [open, unit, defaultParentId, reset])

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const handleError = (error) => {
    if (error.code === 'DUPLICATE_NAME') setError('name', { message: 'validation.unitNameTaken' })
    else if (error.code === 'INVALID_PARENT') setError('parentId', { message: 'validation.parentMissing' })
    else if (error.code === 'INVALID_HIERARCHY') setError('parentId', { message: 'validation.parentCycle' })
    else if (!applyServerFieldErrors(error, setError, ['name', 'parentId'])) setServerError(getErrorMessage(error))
  }

  const onSubmit = (values) => {
    setServerError(null)
    const parentId = values.parentId || null

    if (!isEdit) {
      create.mutate(
        { name: values.name, parentId, ...(!parentId && organizationId ? { organizationId } : {}) },
        {
          onSuccess: (created) => {
            toast.success(t('organization.createdToast', { name: created.name }))
            onSaved?.(created)
            setOpen(false)
          },
          onError: handleError,
        },
      )
      return
    }

    const body = {}
    if (values.name !== unit.name) body.name = values.name
    if (parentId !== unit.parentId) body.parentId = parentId
    if (Object.keys(body).length === 0) {
      setOpen(false)
      return
    }
    update.mutate(
      { id: unit.id, body },
      {
        onSuccess: (updated) => {
          toast.success(t('organization.updatedToast', { name: updated.name }))
          onSaved?.(updated)
          setOpen(false)
        },
        onError: handleError,
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{isEdit ? t('organization.editTitle') : t('organization.createTitle')}</DialogTitle>
          <DialogDescription>{isEdit ? t('organization.editDescription') : t('organization.createDescription')}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="unit-form" onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
          <Field label={t('organization.unitName')} error={errors.name} required>
            {(props) => <Input {...props} {...register('name')} maxLength={100} autoComplete="off" />}
          </Field>
          <Field label={t('organization.parentUnit')} error={errors.parentId} hint={isEdit ? t('organization.parentHintEdit') : undefined}>
            {(props) => (
              <Controller
                control={control}
                name="parentId"
                render={({ field }) => (
                  <UnitSelect {...props} units={flat} exclude={excluded} value={field.value} onChange={field.onChange} emptyLabel={t('organization.noParent')} />
                )}
              />
            )}
          </Field>
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="unit-form" disabled={pending}>
            {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {isEdit ? t('common.saveChanges') : t('organization.createAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

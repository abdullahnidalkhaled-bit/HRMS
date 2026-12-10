import { useEffect, useState } from 'react'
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
import { Textarea } from '@/components/ui/textarea'
import { useAssignManager } from '@/features/transfers/hooks'
import { UserPicker } from '@/features/users/components/UserPicker'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'
import { optionalReason, reasonField } from '@/utils/schemas'

const schema = z.object({ managerId: z.string().min(1, 'validation.managerRequired'), reason: reasonField })

/**
 * From a unit's page: choose which MANAGER takes this unit (PUT /managers/:id/assignment). A manager belongs to exactly one unit, so
 * this MOVES them here from wherever they were; the history records it. Only active managers of the unit's Organization are offered
 * by the picker (the backend refuses an inactive one with 409 MANAGER_INACTIVE and anything but a MANAGER with 400 NOT_A_MANAGER).
 */
export function AssignManagerToUnitDialog({ unit, organizationId, open, onOpenChange }) {
  const { t } = useTranslation()
  const assign = useAssignManager()
  const [serverError, setServerError] = useState(null)

  const {
    control,
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(schema), defaultValues: { managerId: '', reason: '' } })

  useEffect(() => {
    if (open) reset({ managerId: '', reason: '' })
  }, [open, unit?.id, reset])

  if (!unit) return null

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const onSubmit = ({ managerId, reason }) => {
    if (assign.isPending) return
    setServerError(null)
    assign.mutate(
      { id: managerId, body: { orgUnitId: unit.id, ...(optionalReason(reason) ? { reason: optionalReason(reason) } : {}) } },
      {
        onSuccess: (result) => {
          toast[result.changed ? 'success' : 'info'](t(result.changed ? 'assignments.assignedToUnitToast' : 'assignments.unchangedToUnitToast', { unit: unit.name }))
          setOpen(false)
        },
        onError: (error) => {
          if (error.code === 'NOT_FOUND') setError('managerId', { message: 'validation.managerMissing' })
          else if (!applyServerFieldErrors(error, setError, ['reason'])) setServerError(getErrorMessage(error))
        },
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !assign.isPending && setOpen(next)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('assignments.unitDialogTitle', { unit: unit.name })}</DialogTitle>
          <DialogDescription>{t('assignments.unitDialogText')}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="assign-manager-form" onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
          <Field label={t('assignments.manager')} error={errors.managerId} required>
            {() => (
              <Controller
                control={control}
                name="managerId"
                render={({ field }) => (
                  <UserPicker
                    value={field.value}
                    onChange={field.onChange}
                    placeholder={t('assignments.chooseManager')}
                    filters={{ role: 'MANAGER', isActive: true, organizationId }}
                  />
                )}
              />
            )}
          </Field>
          <Field label={t('transfers.reason')} error={errors.reason} hint={t('transfers.reasonHint')}>
            {(props) => <Textarea {...props} {...register('reason')} rows={3} maxLength={500} />}
          </Field>
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={assign.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="assign-manager-form" disabled={assign.isPending}>
            {assign.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t('assignments.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

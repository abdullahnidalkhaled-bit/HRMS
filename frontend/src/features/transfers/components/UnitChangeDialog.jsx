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
import { Textarea } from '@/components/ui/textarea'
import { UnitSelect } from '@/features/org-units/components/UnitSelect'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { useAssignManager, useTransferEmployee } from '@/features/transfers/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'
import { optionalReason, reasonField } from '@/utils/schemas'

const schema = z.object({ orgUnitId: z.string().min(1, 'validation.unitRequired'), reason: reasonField })

// The two operations are the same shape, on different endpoints with different words.
const KINDS = {
  transfer: { useMutate: useTransferEmployee, text: 'transfers', successKey: 'transfers.transferredToast', unchangedKey: 'transfers.unchangedToast' },
  assign: { useMutate: useAssignManager, text: 'assignments', successKey: 'assignments.assignedToast', unchangedKey: 'assignments.unchangedToast' },
}

/**
 * Move ONE person to another unit through the dedicated endpoint:
 *   kind 'transfer' -> POST /users/:id/transfer      (an EMPLOYEE)
 *   kind 'assign'   -> PUT  /managers/:id/assignment (a MANAGER)
 * Never a generic user update: these two record who moved whom, when and why (the history is written by the database in the same
 * transaction). Only ACTIVE units of the person's Organization are offered, and not the one they are already in. `changed: false` (they
 * were already there) is reported as such: nothing was written. The reason is optional; when left empty it is not sent (the backend
 * rejects an empty string).
 */
export function UnitChangeDialog({ kind, person, open, onOpenChange }) {
  const { t } = useTranslation()
  const { isSuperAdmin } = usePermissions()
  const config = KINDS[kind]
  const mutation = config.useMutate()
  const [serverError, setServerError] = useState(null)

  // a SUPER_ADMIN reads the tree of the PERSON's Organization (their own tree is every Organization mixed together)
  const units = useUnitDirectory(isSuperAdmin ? person?.organizationId : undefined, { enabled: open && Boolean(person) })
  const exclude = useMemo(() => new Set(person?.orgUnitId ? [person.orgUnitId] : []), [person])

  const {
    control,
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(schema), defaultValues: { orgUnitId: '', reason: '' } })

  useEffect(() => {
    if (open) reset({ orgUnitId: '', reason: '' })
  }, [open, person?.id, reset])

  if (!person) return null

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const onSubmit = ({ orgUnitId, reason }) => {
    if (mutation.isPending) return // one request per submission, whatever the user's fingers do
    setServerError(null)
    mutation.mutate(
      { id: person.id, body: { orgUnitId, ...(optionalReason(reason) ? { reason: optionalReason(reason) } : {}) } },
      {
        onSuccess: (result) => {
          toast[result.changed ? 'success' : 'info'](t(result.changed ? config.successKey : config.unchangedKey, { name: person.name }))
          setOpen(false)
        },
        onError: (error) => {
          if (error.code === 'INVALID_ORG_UNIT') setError('orgUnitId', { message: 'validation.unitMissing' })
          else if (!applyServerFieldErrors(error, setError, ['orgUnitId', 'reason'])) setServerError(getErrorMessage(error))
        },
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !mutation.isPending && setOpen(next)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(`${config.text}.dialogTitle`, { name: person.name })}</DialogTitle>
          <DialogDescription>{t(`${config.text}.dialogText`)}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="unit-change-form" onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
          <Field label={t(`${config.text}.destination`)} error={errors.orgUnitId} required>
            {(props) => (
              <Controller
                control={control}
                name="orgUnitId"
                render={({ field }) => (
                  <UnitSelect
                    {...props}
                    units={units.flat}
                    exclude={exclude}
                    value={field.value}
                    onChange={field.onChange}
                    placeholder={units.isLoading ? t('common.loading') : t('users.chooseUnit')}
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
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={mutation.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="unit-change-form" disabled={mutation.isPending || units.isLoading}>
            {mutation.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t(`${config.text}.confirm`)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

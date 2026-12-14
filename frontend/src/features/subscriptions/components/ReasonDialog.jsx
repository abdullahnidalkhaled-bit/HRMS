import { useEffect, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { Field } from '@/components/common/Field'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { reasonSchema } from '@/features/subscriptions/schemas'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'

/**
 * A dialog that asks for a MANDATORY reason (3-500 characters) and runs one action with it: suspending or reactivating a subscription, granting or revoking a module
 * exception. `onSubmit(reason)` returns the promise of the request; the dialog closes when it resolves and shows the backend's answer (translated by code) when it fails.
 */
export function ReasonDialog({ open, onOpenChange, title, description, reasonLabel, reasonHint, confirmLabel, destructive = false, pending = false, onSubmit }) {
  const { t } = useTranslation()
  const [serverError, setServerError] = useState(null)
  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(reasonSchema), defaultValues: { reason: '' } })

  useEffect(() => {
    if (open) reset({ reason: '' })
  }, [open, reset])

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const submit = async ({ reason }) => {
    if (pending) return
    setServerError(null)
    try {
      await onSubmit(reason)
      setOpen(false)
    } catch (error) {
      if (!applyServerFieldErrors(error, setError, ['reason'])) setServerError(getErrorMessage(error))
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="reason-form" onSubmit={handleSubmit(submit)} noValidate className="grid gap-4">
          <Field label={reasonLabel} hint={reasonHint} error={errors.reason} required>
            {(props) => <Textarea {...props} {...register('reason')} rows={3} maxLength={500} />}
          </Field>
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="reason-form" variant={destructive ? 'destructive' : 'default'} disabled={pending}>
            {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

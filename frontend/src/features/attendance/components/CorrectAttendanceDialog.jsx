import { useEffect, useMemo, useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Loader2 } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { z } from 'zod'
import { Field } from '@/components/common/Field'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useLocale } from '@/contexts/LocaleContext'
import { useCorrectAttendance } from '@/features/attendance/hooks'
import { COMPANY_TIMEZONE, dateToZonedInput, workDateOf, zonedInputToDate } from '@/utils/dates'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'
import { formatTime, formatYmd } from '@/utils/format'

// PATCH /api/attendance/:id  { checkOutAt: ISO-8601 with offset, reason: 3..500 }
// Rules the backend enforces (and this form checks first): not before the check-in, not in the future, not after the
// employee's next check-in (only the server knows the last one).
const buildSchema = (session) =>
  z
    .object({
      checkOutAt: z.string().min(1, 'validation.required'),
      reason: z.string().trim().min(3, 'validation.reasonMin').max(500, 'validation.reasonMax'),
    })
    .superRefine((data, ctx) => {
      const value = zonedInputToDate(data.checkOutAt)
      if (!value) return
      if (value < new Date(session.checkInAt)) {
        ctx.addIssue({ code: 'custom', path: ['checkOutAt'], message: 'validation.checkoutBeforeCheckin' })
      } else if (value > new Date()) {
        ctx.addIssue({ code: 'custom', path: ['checkOutAt'], message: 'validation.checkoutFuture' })
      }
    })

export function CorrectAttendanceDialog({ session, open, onOpenChange }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const correct = useCorrectAttendance()
  const [serverError, setServerError] = useState(null)

  const schema = useMemo(() => (session ? buildSchema(session) : z.object({})), [session])
  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(schema), defaultValues: { checkOutAt: '', reason: '' } })

  useEffect(() => {
    if (!open || !session) return
    reset({
      checkOutAt: dateToZonedInput(session.checkOutAt ? new Date(session.checkOutAt) : new Date()),
      reason: '',
    })
  }, [open, session, reset])

  if (!session) return null

  const setOpen = (next) => {
    if (!next) setServerError(null)
    onOpenChange(next)
  }

  const onSubmit = ({ checkOutAt, reason }) => {
    setServerError(null)
    correct.mutate(
      { id: session.id, body: { checkOutAt: zonedInputToDate(checkOutAt).toISOString(), reason } },
      {
        onSuccess: () => {
          toast.success(t('attendance.correctedToast'))
          setOpen(false)
        },
        onError: (error) => {
          if (error.code === 'INVALID_ATTENDANCE_INTERVAL') {
            setError('checkOutAt', { message: error.details?.nextCheckInAt ? 'validation.checkoutOverlap' : 'validation.checkoutInvalid' })
          } else if (!applyServerFieldErrors(error, setError, ['checkOutAt', 'reason'])) {
            setServerError(getErrorMessage(error))
          }
        },
      },
    )
  }

  const min = dateToZonedInput(new Date(session.checkInAt))
  const max = dateToZonedInput(new Date())

  return (
    <Dialog open={open} onOpenChange={(next) => !correct.isPending && setOpen(next)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('attendance.correctTitle')}</DialogTitle>
          <DialogDescription>{t('attendance.correctDescription')}</DialogDescription>
        </DialogHeader>

        <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/60 p-3 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">{t('attendance.employee')}</dt>
            <dd className="font-medium">{session.user?.name ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('attendance.date')}</dt>
            <dd className="font-medium">{formatYmd(workDateOf(session), lang)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('attendance.checkInAt')}</dt>
            <dd className="ltr-isolate font-medium">{formatTime(session.checkInAt, lang)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('attendance.currentCheckOut')}</dt>
            <dd className="font-medium">{session.checkOutAt ? <span className="ltr-isolate">{formatTime(session.checkOutAt, lang)}</span> : t('attendance.status.open')}</dd>
          </div>
        </dl>

        {session.autoClosed && <Alert variant="warning">{t('attendance.correctAutoClosedNote')}</Alert>}
        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        <form id="correct-attendance-form" onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
          <Field
            label={t('attendance.newCheckOut')}
            error={errors.checkOutAt}
            hint={t('attendance.timesInZone', { zone: COMPANY_TIMEZONE })}
            required
          >
            {(props) => <Input {...props} {...register('checkOutAt')} type="datetime-local" min={min} max={max} dir="ltr" className="text-start rtl:text-right" />}
          </Field>
          <Field label={t('attendance.reason')} error={errors.reason} hint={t('attendance.reasonHint')} required>
            {(props) => <Textarea {...props} {...register('reason')} rows={3} maxLength={500} />}
          </Field>
        </form>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={correct.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="correct-attendance-form" disabled={correct.isPending}>
            {correct.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t('attendance.saveCorrection')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

import { useRef, useState } from 'react'
import { CalendarCheck, Loader2, LogIn, LogOut, Timer, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ErrorState } from '@/components/common/States'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useLocale } from '@/contexts/LocaleContext'
import { attendanceErrorMessage } from '@/features/attendance/errors'
import { useCheckIn, useCheckOut, useCurrentSession } from '@/features/attendance/hooks'
import { attendanceState, interpretCheckOut } from '@/features/attendance/utils'
import { useNow } from '@/hooks/useNow'
import { usePermissions } from '@/hooks/usePermissions'
import { cn } from '@/lib/utils'
import { sessionZone, workDateOf } from '@/utils/dates'
import { formatClock, formatTime, formatYmd } from '@/utils/format'
import { ATTENDANCE_MODULE } from '@/utils/modules'

/**
 * "Am I checked in?" with the check-in / check-out actions of the signed-in user (POST /attendance/check-in|check-out).
 * Only a MANAGER or an EMPLOYEE records attendance, for themselves: for anybody else this renders nothing (the backend answers 403 anyway).
 *
 * The state comes from the user's most recent session. The backend allows ONE session per work date, even after a check-out, so once
 * today's session is closed the card says it is recorded instead of offering a check-in that would be refused
 * (409 ALREADY_RECORDED_FOR_DATE). The offer is a hint: if it is ever wrong the backend's answer is shown and the card reloads.
 */
export function AttendanceStatusCard({ className, stacked = false }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { can, hasModule } = usePermissions()
  // Check-in and check-out are the ATTENDANCE module's: without it the card is not shown and nothing is requested. The dashboards already leave it out; this keeps any other
  // place that mounts it (and a session that goes stale while it is open) from asking the backend for something it will refuse.
  const allowed = can('attendance:record') && hasModule(ATTENDANCE_MODULE)
  const current = useCurrentSession({ enabled: allowed })
  const checkIn = useCheckIn()
  const checkOut = useCheckOut()
  const submitting = useRef(false) // a second click before React re-renders must not send a second request
  const [voidedNotice, setVoidedNotice] = useState(false) // the last check-out was voided by the backend: said until the next action or a dismissal

  const session = current.data
  const state = attendanceState(session)
  const isOpen = state === 'open'
  const now = useNow(isOpen)
  const busy = checkIn.isPending || checkOut.isPending
  const zone = session ? sessionZone(session) : undefined

  if (!allowed) return null

  const run = (mutation, options) => {
    if (submitting.current || busy) return
    submitting.current = true
    mutation.mutate(undefined, {
      ...options,
      onError: (error) => toast.error(attendanceErrorMessage(error)),
      onSettled: () => {
        submitting.current = false
      },
    })
  }

  const onCheckIn = () => {
    setVoidedNotice(false)
    run(checkIn, { onSuccess: () => toast.success(t('attendance.checkedInToast')) })
  }

  // The answer is interpreted BEFORE anything is shown: a check-out the backend voided (it came too soon after the check-in) is not a completed check-out, whatever
  // shape the answer has for this role. The attendance queries are refreshed by the hook either way, so the card follows the backend's state (no open session; the
  // voided one is excluded from the list), never a stale "checked out".
  const onCheckOut = () =>
    run(checkOut, {
      onSuccess: (answer) => {
        const outcome = interpretCheckOut(answer)
        if (outcome.kind === 'voided') {
          setVoidedNotice(true)
          toast.warning(t('attendance.voided.message'))
        } else if (outcome.kind === 'autoClosed') {
          toast.warning(t('attendance.autoClosedToast'))
        } else {
          toast.success(t('attendance.checkedOutToast'))
        }
      },
    })

  let content
  if (current.isLoading) {
    content = (
      <div className="space-y-3">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-10 w-32" />
      </div>
    )
  } else if (current.isError) {
    content = <ErrorState error={current.error} onRetry={current.refetch} retrying={current.isFetching} compact />
  } else {
    const day = session ? formatYmd(workDateOf(session), lang, { month: 'short', day: 'numeric' }) : ''
    content = (
      <div className={cn('flex flex-col gap-5', !stacked && 'sm:flex-row sm:items-center sm:justify-between')}>
        <div className="space-y-1.5">
          <p className="flex items-center gap-2 text-sm font-medium">
            <span className="relative flex size-2.5" aria-hidden="true">
              {isOpen && <span className="absolute inline-flex size-full animate-ping rounded-full bg-teal opacity-60 motion-reduce:animate-none" />}
              <span className={cn('relative inline-flex size-2.5 rounded-full', isOpen ? 'bg-teal' : 'bg-muted-foreground/50')} />
            </span>
            {isOpen ? t('attendance.statusCheckedIn') : state === 'recordedToday' ? t('attendance.statusRecordedToday') : t('attendance.statusCheckedOut')}
          </p>

          {isOpen ? (
            <>
              <p className="ltr-isolate text-4xl font-semibold tracking-tight text-foreground" aria-label={t('attendance.elapsed')}>
                {formatClock(now - new Date(session.checkInAt).getTime())}
              </p>
              <p className="text-sm text-muted-foreground">{t('attendance.since', { time: formatTime(session.checkInAt, lang, zone), date: day })}</p>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {state === 'recordedToday'
                ? t('attendance.recordedTodayText', { time: formatTime(session.checkOutAt, lang, zone) })
                : session
                  ? t('attendance.lastSession', { time: formatTime(session.checkOutAt, lang, zone), date: day })
                  : t('attendance.noSessionsYet')}
            </p>
          )}
        </div>

        {isOpen ? (
          <Button size="lg" onClick={onCheckOut} disabled={busy} className={cn(stacked ? 'w-full' : 'sm:min-w-40')}>
            {checkOut.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <LogOut className="rtl-flip size-4" aria-hidden="true" />}
            {t('attendance.checkOut')}
          </Button>
        ) : state === 'recordedToday' ? (
          <p className={cn('flex items-center gap-2 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground', stacked && 'w-full')}>
            <CalendarCheck className="size-4 shrink-0" aria-hidden="true" />
            {t('attendance.oneSessionPerDay')}
          </p>
        ) : (
          <Button
            size="lg"
            onClick={onCheckIn}
            disabled={busy}
            className={cn('bg-teal text-teal-foreground hover:bg-teal/90', stacked ? 'w-full' : 'sm:min-w-40')}
          >
            {checkIn.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <LogIn className="rtl-flip size-4" aria-hidden="true" />}
            {t('attendance.checkIn')}
          </Button>
        )}
      </div>
    )
  }

  return (
    <section className={cn('rounded-xl border bg-card p-5 shadow-card', className)} aria-labelledby="attendance-status-title">
      <h2 id="attendance-status-title" className="mb-4 flex items-center gap-2 text-base font-semibold">
        <Timer className="size-4 text-muted-foreground" aria-hidden="true" />
        {t('attendance.myStatus')}
      </h2>
      {voidedNotice && (
        <Alert variant="warning" title={t('attendance.voided.title')} className="mb-4">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <p>{t('attendance.voided.message')}</p>
              <p className="text-muted-foreground">{t('attendance.voided.retry')}</p>
            </div>
            <Button type="button" variant="ghost" size="icon" className="-my-1 shrink-0" onClick={() => setVoidedNotice(false)} aria-label={t('attendance.voided.dismiss')}>
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </Alert>
      )}
      {content}
    </section>
  )
}

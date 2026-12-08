import { Loader2, LogIn, LogOut, Timer } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ErrorState } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useLocale } from '@/contexts/LocaleContext'
import { useCheckIn, useCheckOut, useCurrentSession } from '@/features/attendance/hooks'
import { useNow } from '@/hooks/useNow'
import { cn } from '@/lib/utils'
import { getErrorMessage } from '@/utils/errors'
import { formatClock, formatTime, formatYmd } from '@/utils/format'
import { workDateOf } from '@/utils/dates'

/**
 * "Am I checked in?" with the check-in / check-out actions of the signed-in user (POST /attendance/check-in|check-out).
 * The state comes from the user's most recent session: an open one (no check-out) means checked in.
 */
export function AttendanceStatusCard({ className, stacked = false }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const current = useCurrentSession()
  const checkIn = useCheckIn()
  const checkOut = useCheckOut()

  const session = current.data
  const isOpen = Boolean(session && !session.checkOutAt)
  const now = useNow(isOpen)
  const busy = checkIn.isPending || checkOut.isPending

  const onCheckIn = () =>
    checkIn.mutate(undefined, {
      onSuccess: () => toast.success(t('attendance.checkedInToast')),
      onError: (error) => toast.error(getErrorMessage(error)),
    })

  const onCheckOut = () =>
    checkOut.mutate(undefined, {
      onSuccess: (closed) =>
        closed.autoClosed ? toast.warning(t('attendance.autoClosedToast')) : toast.success(t('attendance.checkedOutToast')),
      onError: (error) => toast.error(getErrorMessage(error)),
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
    content = (
      <div className={cn("flex flex-col gap-5", !stacked && "sm:flex-row sm:items-center sm:justify-between")}>
        <div className="space-y-1.5">
          <p className="flex items-center gap-2 text-sm font-medium">
            <span className="relative flex size-2.5" aria-hidden="true">
              {isOpen && <span className="absolute inline-flex size-full animate-ping rounded-full bg-teal opacity-60 motion-reduce:animate-none" />}
              <span className={cn('relative inline-flex size-2.5 rounded-full', isOpen ? 'bg-teal' : 'bg-muted-foreground/50')} />
            </span>
            {isOpen ? t('attendance.statusCheckedIn') : t('attendance.statusCheckedOut')}
          </p>

          {isOpen ? (
            <>
              <p className="ltr-isolate text-4xl font-semibold tracking-tight text-foreground" aria-label={t('attendance.elapsed')}>
                {formatClock(now - new Date(session.checkInAt).getTime())}
              </p>
              <p className="text-sm text-muted-foreground">
                {t('attendance.since', { time: formatTime(session.checkInAt, lang), date: formatYmd(workDateOf(session), lang, { month: 'short', day: 'numeric' }) })}
              </p>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {session
                ? t('attendance.lastSession', { time: formatTime(session.checkOutAt, lang), date: formatYmd(workDateOf(session), lang, { month: 'short', day: 'numeric' }) })
                : t('attendance.noSessionsYet')}
            </p>
          )}
        </div>

        {isOpen ? (
          <Button size="lg" onClick={onCheckOut} disabled={busy} className={cn(stacked ? "w-full" : "sm:min-w-40")}>
            {checkOut.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <LogOut className="rtl-flip size-4" aria-hidden="true" />}
            {t('attendance.checkOut')}
          </Button>
        ) : (
          <Button
            size="lg"
            onClick={onCheckIn}
            disabled={busy}
            className={cn("bg-teal text-teal-foreground hover:bg-teal/90", stacked ? "w-full" : "sm:min-w-40")}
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
      {content}
    </section>
  )
}

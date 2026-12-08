import { CalendarDays, Clock, ListChecks, Timer } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { StatCard } from '@/components/common/StatCard'
import { useLocale } from '@/contexts/LocaleContext'
import { getErrorMessage } from '@/utils/errors'
import { formatDuration, formatNumber } from '@/utils/format'

/**
 * Statistics of a set of sessions, with their honest limits: only closed sessions add time, and `truncated` says when the
 * range holds more records than were read.
 */
export function SummaryTiles({ summary, query, hintKey = 'attendance.inRange' }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const n = (v) => formatNumber(v, lang)
  const common = { loading: query.isLoading, error: query.isError ? getErrorMessage(query.error) : undefined }
  const prefix = query.data?.truncated ? '≥ ' : ''

  return (
    <section aria-label={t('attendance.summary')} className="space-y-2">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard icon={Clock} label={t('attendance.totalWorked')} value={prefix + formatDuration(summary.totalMs, t, lang)} hint={t(hintKey)} {...common} />
        <StatCard icon={CalendarDays} tone="teal" label={t('attendance.daysWorked')} value={prefix + n(summary.days)} hint={t(hintKey)} {...common} />
        <StatCard icon={Timer} tone="navy" label={t('attendance.avgPerDay')} value={formatDuration(summary.averageMs, t, lang)} hint={t('attendance.onWorkedDays')} {...common} />
        <StatCard
          icon={ListChecks}
          tone="warning"
          label={t('attendance.sessions')}
          value={prefix + n(summary.sessions)}
          hint={t('attendance.sessionsBreakdown', { auto: n(summary.autoClosed), corrected: n(summary.corrected) })}
          {...common}
        />
      </div>
      {query.data?.truncated && <p className="text-xs text-muted-foreground">{t('common.partialData')}</p>}
    </section>
  )
}

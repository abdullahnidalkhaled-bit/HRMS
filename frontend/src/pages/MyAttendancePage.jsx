import { useTranslation } from 'react-i18next'
import { DateRangeFilter } from '@/components/common/DateRangeFilter'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { EmptyState, ErrorState } from '@/components/common/States'
import { AttendanceStatusCard } from '@/features/attendance/components/AttendanceStatusCard'
import { SessionsTable } from '@/features/attendance/components/SessionsTable'
import { SummaryTiles } from '@/features/attendance/components/SummaryTiles'
import { useMyAttendance, useMyAttendanceAll } from '@/features/attendance/hooks'
import { summarizeSessions } from '@/features/attendance/utils'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { useListParams } from '@/hooks/useListParams'
import { addDays, todayYmd } from '@/utils/dates'
import { showsQueryError } from '@/utils/errors'

export default function MyAttendancePage() {
  const { t } = useTranslation()
  const today = todayYmd()
  const { page, limit, filters, set } = useListParams(['from', 'to'])
  // default range: the last 30 days
  const from = filters.from || addDays(today, -29)
  const to = filters.to || today

  const units = useUnitDirectory() // names of the units the sessions were recorded in (only the ones this user can see)
  const list = useMyAttendance({ from, to, page, limit })
  const all = useMyAttendanceAll({ from, to })
  const summary = summarizeSessions(all.data?.items ?? [])

  return (
    <>
      <PageHeader title={t('attendance.myTitle')} description={t('attendance.mySubtitle')} />

      <AttendanceStatusCard />

      <div className="space-y-4 rounded-xl border bg-card p-4 shadow-card">
        <DateRangeFilter from={from} to={to} onChange={(range) => set(range)} />
        <p className="text-xs text-muted-foreground">{t('attendance.perSessionZoneNote')}</p>
      </div>

      <SummaryTiles summary={summary} query={all} />

      {showsQueryError(list) ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={list.error} onRetry={list.refetch} retrying={list.isFetching} />
        </div>
      ) : (
        <div className={list.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={list.isFetching}>
          <SessionsTable
            sessions={list.data?.data}
            loading={list.isLoading}
            unitsById={units.byId}
            empty={<EmptyState filtered title={t('attendance.emptyTitle')} description={t('attendance.emptyMineRange')} />}
          />
        </div>
      )}

      <Pagination meta={list.data?.meta} loading={list.isFetching} onPageChange={(p) => set({ page: p })} onLimitChange={(l) => set({ limit: l })} />
    </>
  )
}

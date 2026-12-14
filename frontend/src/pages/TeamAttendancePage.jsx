import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DateRangeFilter } from '@/components/common/DateRangeFilter'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { EmptyState, ErrorState } from '@/components/common/States'
import { Alert } from '@/components/ui/alert'
import { Label } from '@/components/ui/label'
import { CorrectAttendanceDialog } from '@/features/attendance/components/CorrectAttendanceDialog'
import { SessionsTable } from '@/features/attendance/components/SessionsTable'
import { SummaryTiles } from '@/features/attendance/components/SummaryTiles'
import { useTeamAttendance, useTeamAttendanceAll } from '@/features/attendance/hooks'
import { summarizeSessions } from '@/features/attendance/utils'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { UserPicker } from '@/features/users/components/UserPicker'
import { useListParams } from '@/hooks/useListParams'
import { usePermissions } from '@/hooks/usePermissions'
import { COMPANY_TIMEZONE, todayYmd } from '@/utils/dates'
import { showsQueryError } from '@/utils/errors'

export default function TeamAttendancePage() {
  const { t } = useTranslation()
  const { can, isManager } = usePermissions()

  const today = todayYmd()
  const { page, limit, filters, set, hasFilters } = useListParams(['from', 'to', 'user'])
  const units = useUnitDirectory() // names of the units sessions were RECORDED in
  const [correcting, setCorrecting] = useState(null)

  // default range: today
  const from = filters.from || today
  const to = filters.to || today

  const query = { from, to, userId: filters.user } // the backend scopes it: an ADMIN's Organization, a MANAGER's own sessions and their subtree's employees
  const list = useTeamAttendance({ ...query, page, limit })
  const all = useTeamAttendanceAll(query)
  const summary = summarizeSessions(all.data?.items ?? [])
  const employees = new Set((all.data?.items ?? []).map((s) => s.userId)).size

  return (
    <>
      <PageHeader title={t('attendance.teamTitle')} description={isManager ? t('attendance.teamSubtitleManager') : t('attendance.teamSubtitleAdmin')} />

      {isManager && <Alert variant="info">{t('attendance.managerScopeNote')}</Alert>}

      <div className="space-y-4 rounded-xl border bg-card p-4 shadow-card">
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] lg:items-end">
          <DateRangeFilter from={from} to={to} onChange={(range) => set(range)} />
          <div className="grid gap-1.5">
            <Label>{t('attendance.employee')}</Label>
            <UserPicker
              value={filters.user}
              onChange={(user) => set({ user })}
              placeholder={t('attendance.allEmployees')}
            />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {t('attendance.defaultZoneNote', { zone: COMPANY_TIMEZONE })}
          {employees > 0 && ` · ${t('attendance.employeesInRange', { count: employees })}`}
        </p>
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
            showEmployee
            unitsById={units.byId}
            onCorrect={can('attendance:correct') ? setCorrecting : undefined}
            empty={<EmptyState filtered={hasFilters} title={t('attendance.emptyTitle')} description={t('attendance.emptyTeam')} />}
          />
        </div>
      )}

      <Pagination meta={list.data?.meta} loading={list.isFetching} onPageChange={(p) => set({ page: p })} onLimitChange={(l) => set({ limit: l })} />

      <CorrectAttendanceDialog session={correcting} open={Boolean(correcting)} onOpenChange={(open) => !open && setCorrecting(null)} />
    </>
  )
}

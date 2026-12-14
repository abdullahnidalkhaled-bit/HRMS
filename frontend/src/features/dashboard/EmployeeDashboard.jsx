import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, CalendarDays, Clock, Network, Timer } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ChartCard, ChartTable } from '@/components/charts/ChartParts'
import { ColumnChart } from '@/components/charts/ColumnChart'
import { EmptyState, ErrorState } from '@/components/common/States'
import { StatCard } from '@/components/common/StatCard'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useAuth } from '@/contexts/AuthContext'
import { useLocale } from '@/contexts/LocaleContext'
import { AttendanceStatusCard } from '@/features/attendance/components/AttendanceStatusCard'
import { SessionsTable } from '@/features/attendance/components/SessionsTable'
import { useMyAttendance, useMyAttendanceAll } from '@/features/attendance/hooks'
import { hoursPerDay, summarizeSessions } from '@/features/attendance/utils'
import { useOrgUnit, useUnitDirectory } from '@/features/org-units/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { addDays, eachDay, todayYmd } from '@/utils/dates'
import { getErrorMessage } from '@/utils/errors'
import { formatDuration, formatNumber, formatYmd } from '@/utils/format'
import { ATTENDANCE_MODULE } from '@/utils/modules'

/**
 * EMPLOYEE overview (also shown to anyone who can only see themselves): own attendance and own unit. Attendance is an OPTIONAL module: while the organization does not have it,
 * no attendance widget is shown and no attendance request is made; the unit is core and always shown.
 */
export default function EmployeeDashboard() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { user } = useAuth()
  const { hasModule } = usePermissions()
  const attendanceOn = hasModule(ATTENDANCE_MODULE)
  const n = (value) => formatNumber(value, lang)

  const today = todayYmd()
  const weekDays = useMemo(() => eachDay(addDays(today, -6), today), [today])
  const range = { from: weekDays[0], to: today }

  const week = useMyAttendanceAll(range, { enabled: attendanceOn })
  const recent = useMyAttendance({ page: 1, limit: 5 }, { enabled: attendanceOn })
  const unit = useOrgUnit(user.orgUnitId, { enabled: Boolean(user.orgUnitId) })
  const units = useUnitDirectory({ enabled: attendanceOn }) // names of the units the recent sessions were recorded in (only the ones this user can see)

  const sessions = week.data?.items ?? []
  const summary = summarizeSessions(sessions)
  const chart = hoursPerDay(sessions, weekDays)
  const hours = (v) => t('common.hoursValue', { value: formatNumber(v, lang, { maximumFractionDigits: 1 }) })
  const dayLong = (ymd) => formatYmd(ymd, lang)

  return (
    <div className="space-y-6">
      <div className="grid gap-4 lg:grid-cols-3">
        {attendanceOn && <AttendanceStatusCard className="lg:col-span-2" />}

        <section className={`rounded-xl border bg-card p-5 shadow-card ${attendanceOn ? '' : 'lg:col-span-3'}`} aria-labelledby="my-unit-title">
          <h2 id="my-unit-title" className="mb-4 flex items-center gap-2 text-base font-semibold">
            <Network className="size-4 text-muted-foreground" aria-hidden="true" />
            {t('dashboard.myUnit')}
          </h2>
          {!user.orgUnitId ? (
            <p className="text-sm text-muted-foreground">{t('dashboard.noUnitAssigned')}</p>
          ) : unit.isLoading ? (
            <Skeleton className="h-12 w-full" />
          ) : unit.isError ? (
            <ErrorState error={unit.error} onRetry={unit.refetch} compact />
          ) : (
            <div className="space-y-1">
              <p className="text-lg font-semibold">{unit.data.name}</p>
              {unit.data.parent && <p className="text-sm text-muted-foreground">{t('dashboard.partOf', { name: unit.data.parent.name })}</p>}
              <p className="pt-2 text-sm text-muted-foreground">{t('dashboard.unitMembers', { count: n(unit.data._count.users) })}</p>
            </div>
          )}
        </section>
      </div>

      {attendanceOn && (
        <>
          <section aria-label={t('dashboard.keyFigures')} className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              icon={Clock}
              label={t('dashboard.hoursWeek')}
              value={formatDuration(summary.totalMs, t, lang)}
              hint={t('dashboard.last7Days')}
              loading={week.isLoading}
              error={week.isError ? getErrorMessage(week.error) : undefined}
            />
            <StatCard
              icon={CalendarDays}
              tone="teal"
              label={t('dashboard.daysWorked')}
              value={n(summary.days)}
              hint={t('dashboard.last7Days')}
              loading={week.isLoading}
              error={week.isError ? getErrorMessage(week.error) : undefined}
            />
            <StatCard
              icon={Timer}
              tone="navy"
              label={t('dashboard.avgPerDay')}
              value={formatDuration(summary.averageMs, t, lang)}
              hint={t('dashboard.onWorkedDays')}
              loading={week.isLoading}
              error={week.isError ? getErrorMessage(week.error) : undefined}
            />
            <StatCard
              icon={Clock}
              tone="warning"
              label={t('dashboard.sessions')}
              value={n(summary.sessions)}
              hint={summary.autoClosed ? t('dashboard.autoClosedCount', { count: n(summary.autoClosed) }) : t('dashboard.last7Days')}
              loading={week.isLoading}
              error={week.isError ? getErrorMessage(week.error) : undefined}
            />
          </section>

          <ChartCard
            title={t('dashboard.hoursChartTitle')}
            description={t('dashboard.hoursChartDescription')}
            loading={week.isLoading}
            note={week.data?.truncated ? t('common.partialData') : t('dashboard.hoursNote')}
            table={
              <ChartTable
                caption={t('dashboard.hoursChartTitle')}
                headers={[t('attendance.date'), t('dashboard.hours')]}
                rows={chart.map((d) => [dayLong(d.day), hours(d.hours)])}
              />
            }
          >
            {week.isLoading ? (
              <Skeleton className="h-60 w-full" />
            ) : week.isError ? (
              <ErrorState error={week.error} onRetry={week.refetch} retrying={week.isFetching} compact />
            ) : (
              <ColumnChart
                data={chart}
                xKey="day"
                yKey="hours"
                allowDecimals
                xTickFormatter={(ymd) => formatYmd(ymd, lang, { weekday: 'short', day: 'numeric' })}
                labelFormatter={dayLong}
                valueFormatter={hours}
                ariaLabel={t('dashboard.hoursChartTitle')}
              />
            )}
          </ChartCard>

          <section aria-labelledby="recent-sessions-title" className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h2 id="recent-sessions-title" className="text-base font-semibold">
                {t('dashboard.recentSessions')}
              </h2>
              <Button asChild variant="ghost" size="sm">
                <Link to="/attendance">
                  {t('common.viewAll')}
                  <ArrowRight className="rtl-flip size-4" aria-hidden="true" />
                </Link>
              </Button>
            </div>
            {recent.isError ? (
              <div className="rounded-xl border bg-card shadow-card">
                <ErrorState error={recent.error} onRetry={recent.refetch} retrying={recent.isFetching} compact />
              </div>
            ) : (
              <SessionsTable
                sessions={recent.data?.data}
                loading={recent.isLoading}
                skeletonRows={3}
                unitsById={units.byId}
                empty={<EmptyState compact title={t('attendance.emptyTitle')} description={t('attendance.emptyMine')} />}
              />
            )}
          </section>
        </>
      )}
    </div>
  )
}

import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, Building, Building2, CalendarCheck, UserCheck, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ChartCard, ChartTable } from '@/components/charts/ChartParts'
import { ColumnChart } from '@/components/charts/ColumnChart'
import { HorizontalBars } from '@/components/charts/HorizontalBars'
import { EmptyState, ErrorState } from '@/components/common/States'
import { StatCard } from '@/components/common/StatCard'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useLocale } from '@/contexts/LocaleContext'
import { AttendanceStatusCard } from '@/features/attendance/components/AttendanceStatusCard'
import { useTeamAttendanceAll, useWeekCheckins } from '@/features/attendance/hooks'
import { recordedUnit } from '@/features/attendance/utils'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { useOrganizations } from '@/features/organizations/hooks'
import { useUserCount } from '@/features/users/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { addDays, eachDay, sessionZone, todayYmd, workDateOf } from '@/utils/dates'
import { getErrorMessage } from '@/utils/errors'
import { formatNumber, formatTime, formatYmd } from '@/utils/format'

/**
 * SUPER_ADMIN, ADMIN and MANAGER overview. Every figure is computed from real list endpoints (`meta.total` of 1-row pages, the org tree,
 * today's attendance records): the backend has no statistics API. The scope is the backend's: a SUPER_ADMIN's numbers are the whole
 * installation's, an ADMIN's their Organization's, a MANAGER's their own tree (their team). Check-in belongs to people who work in a
 * unit (MANAGER, EMPLOYEE): an ADMIN or SUPER_ADMIN is not shown the card.
 */
export default function AdminDashboard() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { isAdmin, isSuperAdmin, can } = usePermissions()
  const roles = isSuperAdmin ? ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'EMPLOYEE'] : ['ADMIN', 'MANAGER', 'EMPLOYEE']
  const n = (value) => formatNumber(value, lang)

  const today = todayYmd()
  const yesterday = addDays(today, -1)
  const weekDays = useMemo(() => eachDay(addDays(today, -6), today), [today])

  const total = useUserCount({})
  const active = useUserCount({ isActive: true })
  // one hook per possible role (hooks cannot be conditional); the SUPER_ADMIN count is only asked for by a SUPER_ADMIN
  const superAdmins = useUserCount({ isActive: true, role: 'SUPER_ADMIN' }, { enabled: isSuperAdmin })
  const roleQueries = { SUPER_ADMIN: superAdmins, ADMIN: useUserCount({ isActive: true, role: 'ADMIN' }), MANAGER: useUserCount({ isActive: true, role: 'MANAGER' }), EMPLOYEE: useUserCount({ isActive: true, role: 'EMPLOYEE' }) }
  const roleCounts = roles.map((role) => roleQueries[role])
  const organizations = useOrganizations({ page: 1, limit: 1 }, { enabled: isSuperAdmin })
  const units = useUnitDirectory()
  const recent = useTeamAttendanceAll({ from: yesterday, to: today })
  const week = useWeekCheckins(weekDays)

  // ---- today ------------------------------------------------------------------------------------------------------------
  const sessions = recent.data?.items ?? []
  const todaySessions = sessions.filter((s) => workDateOf(s) === today)
  const presentToday = new Set(todaySessions.map((s) => s.userId)).size
  const openNow = sessions.filter((s) => !s.checkOutAt)
  const partial = recent.data?.truncated

  // ---- charts --------------------------------------------------------------------------------------------------------------
  const trend = weekDays.map((day, i) => ({ day, count: week[i]?.data ?? 0 }))
  const trendLoading = week.some((q) => q.isLoading)
  const trendError = week.find((q) => q.isError)?.error
  const roleData = roles.map((role, i) => ({ role: t(`roles.${role}`), count: roleCounts[i].data ?? 0 }))
  const rolesLoading = roleCounts.some((q) => q.isLoading)
  const rolesError = roleCounts.find((q) => q.isError)?.error

  const inactive = total.data !== undefined && active.data !== undefined ? total.data - active.data : undefined
  const dayLabel = (ymd) => formatYmd(ymd, lang, { weekday: 'short', day: 'numeric' })
  const dayLong = (ymd) => formatYmd(ymd, lang)

  return (
    <div className="space-y-6">
      {/* ---- key figures ---- */}
      <section aria-label={t('dashboard.keyFigures')} className={`grid gap-4 sm:grid-cols-2 ${isSuperAdmin ? 'xl:grid-cols-5' : 'xl:grid-cols-4'}`}>
        {isSuperAdmin && (
          <StatCard
            icon={Building}
            tone="navy"
            label={t('dashboard.organizations')}
            value={n(organizations.data?.meta.total)}
            loading={organizations.isLoading}
            error={organizations.isError ? getErrorMessage(organizations.error) : undefined}
            to="/organizations"
          />
        )}
        <StatCard
          icon={Users}
          label={isAdmin || isSuperAdmin ? t('dashboard.totalUsers') : t('dashboard.teamMembers')}
          value={n(total.data)}
          hint={inactive === undefined ? undefined : t('dashboard.activeInactive', { active: n(active.data), inactive: n(inactive) })}
          loading={total.isLoading}
          error={total.isError ? getErrorMessage(total.error) : undefined}
          to="/users"
        />
        <StatCard
          icon={Building2}
          tone="navy"
          label={t('dashboard.orgUnits')}
          value={n(units.flat.length)}
          hint={t('dashboard.topLevel', { count: n(units.tree.length) })}
          loading={units.isLoading}
          error={units.isError ? getErrorMessage(units.error) : undefined}
          to="/organization"
        />
        <StatCard
          icon={CalendarCheck}
          tone="teal"
          label={t('dashboard.presentToday')}
          value={`${partial ? '≥' : ''}${n(presentToday)}`}
          hint={active.data !== undefined ? t('dashboard.ofActive', { count: n(active.data) }) : undefined}
          loading={recent.isLoading}
          error={recent.isError ? getErrorMessage(recent.error) : undefined}
          to="/attendance/team"
        />
        <StatCard
          icon={UserCheck}
          tone="warning"
          label={t('dashboard.checkedInNow')}
          value={`${partial ? '≥' : ''}${n(openNow.length)}`}
          hint={t('dashboard.sessionsToday', { count: n(todaySessions.length) })}
          loading={recent.isLoading}
          error={recent.isError ? getErrorMessage(recent.error) : undefined}
          to="/attendance/team"
        />
      </section>

      {/* ---- charts ---- */}
      <div className="grid gap-4 lg:grid-cols-3">
        <ChartCard
          className="lg:col-span-2"
          title={t('dashboard.checkinsTitle')}
          description={t('dashboard.checkinsDescription')}
          loading={trendLoading}
          table={
            <ChartTable
              caption={t('dashboard.checkinsTitle')}
              headers={[t('attendance.date'), t('dashboard.checkins')]}
              rows={trend.map((d) => [dayLong(d.day), n(d.count)])}
            />
          }
        >
          {trendLoading ? (
            <Skeleton className="h-60 w-full" />
          ) : trendError ? (
            <ErrorState error={trendError} onRetry={() => week.forEach((q) => q.refetch())} compact />
          ) : (
            <ColumnChart
              data={trend}
              xKey="day"
              yKey="count"
              xTickFormatter={dayLabel}
              labelFormatter={dayLong}
              valueFormatter={(v) => `${n(v)}`}
              ariaLabel={t('dashboard.checkinsTitle')}
            />
          )}
        </ChartCard>

        <ChartCard
          title={t('dashboard.rolesTitle')}
          description={t('dashboard.rolesDescription')}
          loading={rolesLoading}
          table={<ChartTable caption={t('dashboard.rolesTitle')} headers={[t('common.role'), t('dashboard.users')]} rows={roleData.map((d) => [d.role, n(d.count)])} />}
        >
          {rolesLoading ? (
            <Skeleton className="h-32 w-full" />
          ) : rolesError ? (
            <ErrorState error={rolesError} onRetry={() => roleCounts.forEach((q) => q.refetch())} compact />
          ) : (
            <HorizontalBars
              data={roleData}
              nameKey="role"
              valueKey="count"
              valueFormatter={(v) => n(v)}
              seriesName={t('dashboard.users')}
              ariaLabel={t('dashboard.rolesTitle')}
            />
          )}
        </ChartCard>
      </div>

      {/* ---- me + who is working now ---- */}
      <div className="grid gap-4 lg:grid-cols-3">
        {can('attendance:record') && <AttendanceStatusCard stacked />}

        <section className={`rounded-xl border bg-card p-5 shadow-card ${can('attendance:record') ? 'lg:col-span-2' : 'lg:col-span-3'}`} aria-labelledby="working-now-title">
          <div className="mb-4 flex items-center justify-between gap-3">
            <div>
              <h2 id="working-now-title" className="text-base font-semibold">
                {t('dashboard.workingNow')}
              </h2>
              <p className="text-sm text-muted-foreground">{t('dashboard.workingNowDescription')}</p>
            </div>
            <Button asChild variant="ghost" size="sm">
              <Link to="/attendance/team">
                {t('common.viewAll')}
                <ArrowRight className="rtl-flip size-4" aria-hidden="true" />
              </Link>
            </Button>
          </div>

          {recent.isLoading ? (
            <div className="space-y-3">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : recent.isError ? (
            <ErrorState error={recent.error} onRetry={recent.refetch} retrying={recent.isFetching} compact />
          ) : openNow.length === 0 ? (
            <EmptyState compact title={t('dashboard.nobodyWorking')} description={t('dashboard.nobodyWorkingText')} />
          ) : (
            <ul className="divide-y">
              {openNow.slice(0, 6).map((s) => (
                <li key={s.id} className="flex items-center gap-3 py-2.5">
                  <UserAvatar name={s.user?.name} seed={s.user?.id} />
                  <div className="min-w-0 flex-1">
                    <Link to={`/users/${s.user?.id}`} className="block truncate text-sm font-medium hover:underline">
                      {s.user?.name}
                    </Link>
                    <p className="truncate text-xs text-muted-foreground">
                      {/* the unit the session was RECORDED in, never the employee's current one */}
                      {(() => {
                        const unit = recordedUnit(s, units.byId)
                        return unit.kind === 'unit' ? unit.name : t(unit.kind === 'unrecorded' ? 'attendance.unitNotRecorded' : 'common.unitUnavailable')
                      })()}
                    </p>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {t('dashboard.since', { time: formatTime(s.checkInAt, lang, sessionZone(s)) })}
                  </p>
                </li>
              ))}
            </ul>
          )}
          {partial && <p className="mt-3 text-xs text-muted-foreground">{t('common.partialData')}</p>}
        </section>
      </div>
    </div>
  )
}

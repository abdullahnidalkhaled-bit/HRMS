import { Link } from 'react-router-dom'
import { ArrowRight, Building, Hourglass, ShieldCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActiveBadge, SetupBadge } from '@/components/common/Badges'
import { EmptyState, ErrorState } from '@/components/common/States'
import { StatCard } from '@/components/common/StatCard'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useLocale } from '@/contexts/LocaleContext'
import { useOrganizations } from '@/features/organizations/hooks'
import { useUserCount } from '@/features/users/hooks'
import { getErrorMessage } from '@/utils/errors'
import { formatDate, formatNumber } from '@/utils/format'

/**
 * The overview of the platform identity (SUPER_ADMIN): the Organizations and the administrators who run them. Every figure is the `meta.total` of a real list endpoint
 * (the backend has no statistics API), and a figure that failed shows "—" with its reason, never a made-up number. Nothing operational is here (people, units,
 * attendance): the platform identity has none of it and the backend refuses those requests.
 */
export default function PlatformDashboard() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const n = (value) => formatNumber(value, lang)

  const newest = useOrganizations({ page: 1, limit: 5 }) // also the total: meta.total is of the whole list
  const active = useOrganizations({ page: 1, limit: 1, isActive: true })
  const pending = useOrganizations({ page: 1, limit: 1, setupComplete: false })
  const administrators = useUserCount({ role: 'ADMIN' })
  const activeAdministrators = useUserCount({ role: 'ADMIN', isActive: true })

  const total = newest.data?.meta.total
  const inactiveOrganizations = total !== undefined && active.data ? total - active.data.meta.total : undefined
  const inactiveAdministrators = administrators.data !== undefined && activeAdministrators.data !== undefined ? administrators.data - activeAdministrators.data : undefined
  const organizations = newest.data?.data ?? []

  return (
    <div className="space-y-6">
      <section aria-label={t('dashboard.keyFigures')} className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <StatCard
          icon={Building}
          tone="navy"
          label={t('dashboard.organizations')}
          value={n(total)}
          hint={inactiveOrganizations === undefined ? undefined : t('dashboard.activeInactive', { active: n(active.data.meta.total), inactive: n(inactiveOrganizations) })}
          loading={newest.isLoading}
          error={newest.isError ? getErrorMessage(newest.error) : undefined}
          to="/organizations"
        />
        <StatCard
          icon={Hourglass}
          tone="warning"
          label={t('dashboard.pendingSetup')}
          value={n(pending.data?.meta.total)}
          hint={t('dashboard.pendingSetupHint')}
          loading={pending.isLoading}
          error={pending.isError ? getErrorMessage(pending.error) : undefined}
          to="/organizations?setup=pending"
        />
        <StatCard
          icon={ShieldCheck}
          tone="teal"
          label={t('dashboard.administrators')}
          value={n(administrators.data)}
          hint={inactiveAdministrators === undefined ? undefined : t('dashboard.activeInactive', { active: n(activeAdministrators.data), inactive: n(inactiveAdministrators) })}
          loading={administrators.isLoading}
          error={administrators.isError ? getErrorMessage(administrators.error) : undefined}
          to="/users"
        />
      </section>

      <section className="rounded-xl border bg-card p-5 shadow-card" aria-labelledby="newest-organizations-title">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div>
            <h2 id="newest-organizations-title" className="text-base font-semibold">
              {t('dashboard.newestOrganizations')}
            </h2>
            <p className="text-sm text-muted-foreground">{t('dashboard.newestOrganizationsDescription')}</p>
          </div>
          <Button asChild variant="ghost" size="sm">
            <Link to="/organizations">
              {t('common.viewAll')}
              <ArrowRight className="rtl-flip size-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>

        {newest.isLoading ? (
          <div className="space-y-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : newest.isError ? (
          <ErrorState error={newest.error} onRetry={newest.refetch} retrying={newest.isFetching} compact />
        ) : organizations.length === 0 ? (
          <EmptyState compact title={t('organizations.emptyTitle')} description={t('organizations.emptyText')} />
        ) : (
          <ul className="divide-y">
            {organizations.map((organization) => (
              <li key={organization.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                <Link to={`/organizations/${organization.id}`} className="min-w-0 flex-1 truncate text-sm font-medium hover:underline">
                  {organization.name}
                </Link>
                <SetupBadge complete={organization.setupComplete} />
                <ActiveBadge active={organization.isActive} />
                <span className="whitespace-nowrap text-xs text-muted-foreground">{formatDate(organization.createdAt, lang)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

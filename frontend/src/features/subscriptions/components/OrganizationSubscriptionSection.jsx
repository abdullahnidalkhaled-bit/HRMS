import { useTranslation } from 'react-i18next'
import { ErrorState } from '@/components/common/States'
import { Skeleton } from '@/components/ui/skeleton'
import { OrganizationModulesTable } from '@/features/subscriptions/components/OrganizationModulesTable'
import { SubscriptionCard } from '@/features/subscriptions/components/SubscriptionCard'
import { SubscriptionExplainer } from '@/features/subscriptions/components/SubscriptionExplainer'
import { useOrganizationSubscription } from '@/features/subscriptions/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { showsQueryError } from '@/utils/errors'

/**
 * "Subscription and modules" of one Organization, on its details page: the subscription and its modules, with the rules written next to them. Platform management only
 * (ability `platform:manage`): any other role renders nothing and asks for nothing. One request reads the subscription and the state of every module.
 */
export function OrganizationSubscriptionSection({ organization }) {
  const { t } = useTranslation()
  const { can } = usePermissions()
  const allowed = can('platform:manage')
  const query = useOrganizationSubscription(organization.id, { enabled: allowed })
  if (!allowed) return null

  return (
    <section className="space-y-3" aria-labelledby="subscription-title">
      <div>
        <h2 id="subscription-title" className="text-base font-semibold">
          {t('subscriptions.section.title')}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('subscriptions.section.subtitle')}</p>
      </div>

      <SubscriptionExplainer />

      {showsQueryError(query) ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState compact error={query.error} onRetry={() => query.refetch()} retrying={query.isFetching} />
        </div>
      ) : query.isPending ? (
        <Skeleton className="h-48 w-full rounded-xl" />
      ) : (
        <>
          <SubscriptionCard organization={organization} subscription={query.data} />
          <h3 className="pt-2 text-sm font-semibold">{t('subscriptions.modules.title')}</h3>
          <OrganizationModulesTable organization={organization} subscription={query.data} />
        </>
      )}
    </section>
  )
}

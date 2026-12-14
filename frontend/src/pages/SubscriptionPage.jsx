import { useTranslation } from 'react-i18next'
import { PageHeader } from '@/components/common/PageHeader'
import { ErrorState } from '@/components/common/States'
import { Skeleton } from '@/components/ui/skeleton'
import { OwnSubscriptionView } from '@/features/subscriptions/components/OwnSubscriptionView'
import { SubscriptionExplainer } from '@/features/subscriptions/components/SubscriptionExplainer'
import { useOwnSubscription } from '@/features/subscriptions/hooks'
import { showsQueryError } from '@/utils/errors'

/**
 * "Subscription": the read-only view of an ADMIN of their own organization's plan and modules (GET /api/subscription). The route is guarded by the ability
 * `subscription:viewOwn` (ADMIN only), so no other role mounts it or sends the request; a platform administrator manages the subscription itself.
 */
export default function SubscriptionPage() {
  const { t } = useTranslation()
  const query = useOwnSubscription()

  return (
    <>
      <PageHeader title={t('subscriptions.own.title')} description={t('subscriptions.own.subtitle')} />

      <SubscriptionExplainer audience="admin" />

      {showsQueryError(query) ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      ) : query.isPending ? (
        <Skeleton className="h-56 w-full rounded-xl" />
      ) : (
        <OwnSubscriptionView subscription={query.data} />
      )}
    </>
  )
}

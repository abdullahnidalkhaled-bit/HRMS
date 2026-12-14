import { useTranslation } from 'react-i18next'
import { ErrorState } from '@/components/common/States'
import { Skeleton } from '@/components/ui/skeleton'
import { HistoryList } from '@/features/subscriptions/components/HistoryList'
import { useSubscriptionHistory } from '@/features/subscriptions/hooks'
import { showsQueryError } from '@/utils/errors'

const FIRST_PAGE = { page: 1, limit: 20 }

/** The audit trail of the subscription of one Organization. Mounted only while it is open, so it asks for nothing until somebody wants to read it. */
export function SubscriptionHistoryPanel({ organizationId }) {
  const { t } = useTranslation()
  const query = useSubscriptionHistory(organizationId, FIRST_PAGE)

  return (
    <section aria-label={t('subscriptions.history.subscriptionTitle')} className="space-y-2">
      <h4 className="text-sm font-semibold">{t('subscriptions.history.subscriptionTitle')}</h4>
      {showsQueryError(query) ? (
        <ErrorState compact error={query.error} onRetry={() => query.refetch()} retrying={query.isFetching} />
      ) : query.isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : (
        <HistoryList rows={query.data.data} total={query.data.meta.total} />
      )}
    </section>
  )
}

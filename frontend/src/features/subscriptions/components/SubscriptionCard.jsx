import { useState } from 'react'
import { History, PauseCircle, PlayCircle, Repeat, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useLocale } from '@/contexts/LocaleContext'
import { AssignPlanDialog } from '@/features/subscriptions/components/AssignPlanDialog'
import { RemovePlanDialog } from '@/features/subscriptions/components/RemovePlanDialog'
import { SubscriptionStatusBadge } from '@/features/subscriptions/components/SubscriptionBadges'
import { SubscriptionHistoryPanel } from '@/features/subscriptions/components/SubscriptionHistoryPanel'
import { SubscriptionStatusDialog } from '@/features/subscriptions/components/SubscriptionStatusDialog'
import { formatDateTime } from '@/utils/format'

function Fact({ label, children }) {
  return (
    <div className="space-y-1">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  )
}

/**
 * The subscription of one Organization, for a SUPER_ADMIN: its plan, whether it is ACTIVE or SUSPENDED (or there is none yet), when and by whom the plan was assigned,
 * and the actions that change it. An Organization without a subscription has nothing to suspend: those controls are disabled and say why. `subscription` is the answer of
 * GET /organizations/:id/subscription (status null = no subscription row).
 */
export function SubscriptionCard({ organization, subscription }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const [assigning, setAssigning] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [suspending, setSuspending] = useState(false)
  const [reactivating, setReactivating] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)

  const { plan, status } = subscription
  const hasSubscription = status !== null
  const suspended = status === 'SUSPENDED'

  return (
    <section aria-label={t('subscriptions.card.title')} className="space-y-4 rounded-xl border bg-card p-5 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h3 className="text-sm font-semibold">{t('subscriptions.card.title')}</h3>
          <SubscriptionStatusBadge status={status} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant={plan ? 'outline' : 'default'} onClick={() => setAssigning(true)}>
            <Repeat className="size-4" aria-hidden="true" />
            {plan ? t('subscriptions.card.change') : t('subscriptions.card.assign')}
          </Button>
          {plan && (
            <Button size="sm" variant="outline" onClick={() => setRemoving(true)}>
              <Trash2 className="size-4" aria-hidden="true" />
              {t('subscriptions.card.remove')}
            </Button>
          )}
          {suspended ? (
            <Button size="sm" variant="outline" onClick={() => setReactivating(true)}>
              <PlayCircle className="size-4" aria-hidden="true" />
              {t('subscriptions.card.reactivate')}
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={!hasSubscription} onClick={() => setSuspending(true)}>
              <PauseCircle className="size-4" aria-hidden="true" />
              {t('subscriptions.card.suspend')}
            </Button>
          )}
        </div>
      </div>

      <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-3">
        <Fact label={t('subscriptions.card.plan')}>
          {plan ? (
            <>
              <span className="font-medium">{plan.name}</span> <span className="ltr-isolate text-xs text-muted-foreground">({plan.code})</span>
            </>
          ) : (
            <span className="text-muted-foreground">{t('subscriptions.card.noPlan')}</span>
          )}
        </Fact>
        <Fact label={t('subscriptions.card.assigned')}>
          {subscription.assignedAt ? (
            <>
              {formatDateTime(subscription.assignedAt, lang)}
              {subscription.assignedBy && <span className="block text-xs text-muted-foreground">{t('subscriptions.card.by', { name: subscription.assignedBy.name })}</span>}
            </>
          ) : (
            '—'
          )}
        </Fact>
        <Fact label={t('subscriptions.card.statusChanged')}>
          {subscription.statusChangedAt ? (
            <>
              {formatDateTime(subscription.statusChangedAt, lang)}
              {subscription.statusChangedBy && (
                <span className="block text-xs text-muted-foreground">{t('subscriptions.card.by', { name: subscription.statusChangedBy.name })}</span>
              )}
            </>
          ) : (
            '—'
          )}
        </Fact>
      </dl>

      {!hasSubscription && (
        <>
          <p className="text-sm text-muted-foreground">{t('subscriptions.card.noSubscription')}</p>
          <p className="text-xs text-muted-foreground">{t('subscriptions.card.needsSubscription')}</p>
        </>
      )}
      {hasSubscription && !plan && <p className="text-sm text-muted-foreground">{t('subscriptions.card.noPlanSubscription')}</p>}
      {plan && !plan.isActive && <p className="text-xs text-muted-foreground">{t('subscriptions.card.inactivePlan')}</p>}

      {hasSubscription && (
        <div className="space-y-3 border-t pt-3">
          <Button size="sm" variant="ghost" aria-expanded={historyOpen} onClick={() => setHistoryOpen((open) => !open)}>
            <History className="size-4" aria-hidden="true" />
            {historyOpen ? t('subscriptions.card.hideHistory') : t('subscriptions.card.showHistory')}
          </Button>
          {historyOpen && <SubscriptionHistoryPanel organizationId={organization.id} />}
        </div>
      )}

      <AssignPlanDialog organization={organization} subscription={subscription} open={assigning} onOpenChange={setAssigning} />
      <RemovePlanDialog organization={organization} open={removing} onOpenChange={setRemoving} />
      <SubscriptionStatusDialog organization={organization} status="SUSPENDED" open={suspending} onOpenChange={setSuspending} />
      <SubscriptionStatusDialog organization={organization} status="ACTIVE" open={reactivating} onOpenChange={setReactivating} />
    </section>
  )
}

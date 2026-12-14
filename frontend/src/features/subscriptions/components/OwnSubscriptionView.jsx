import { useTranslation } from 'react-i18next'
import { EmptyState } from '@/components/common/States'
import { Alert } from '@/components/ui/alert'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useLocale } from '@/contexts/LocaleContext'
import { ActivatedBadge, AvailableBadge, EntitledBadge, SubscriptionStatusBadge } from '@/features/subscriptions/components/SubscriptionBadges'
import { formatDateTime } from '@/utils/format'

const COLUMNS = ['subscriptions.modules.module', 'subscriptions.modules.entitled', 'subscriptions.modules.activated', 'subscriptions.modules.available']

function Fact({ label, children }) {
  return (
    <div className="space-y-1">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  )
}

/**
 * What an ADMIN may know about THEIR organization's subscription (GET /api/subscription): the plan, whether it is active or suspended, when the plan was assigned, and for
 * every optional module whether the organization is entitled to it, has it activated, and whether it is available. Read only: a platform administrator manages all of it,
 * so there is no control here, and the backend sends no ids, no exception reasons and nobody's name.
 */
export function OwnSubscriptionView({ subscription }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { plan, status, modules } = subscription

  return (
    <div className="space-y-5">
      {plan ? (
        <section aria-label={t('subscriptions.own.plan')} className="space-y-4 rounded-xl border bg-card p-5 shadow-card">
          <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-3">
            <Fact label={t('subscriptions.own.plan')}>
              <span className="font-medium">{plan.name}</span> <span className="ltr-isolate text-xs text-muted-foreground">({plan.code})</span>
            </Fact>
            <Fact label={t('subscriptions.own.status')}>
              <SubscriptionStatusBadge status={status} />
            </Fact>
            <Fact label={t('subscriptions.own.assigned')}>{subscription.assignedAt ? formatDateTime(subscription.assignedAt, lang) : '—'}</Fact>
          </dl>
        </section>
      ) : (
        <div className="rounded-xl border bg-card shadow-card">
          <EmptyState title={t('subscriptions.own.noPlanTitle')} description={t('subscriptions.own.noPlanText')} />
        </div>
      )}

      {status === 'SUSPENDED' && <Alert variant="warning">{t('subscriptions.own.suspendedText')}</Alert>}

      <section aria-label={t('subscriptions.own.modules')} className="space-y-2">
        <h2 className="text-base font-semibold">{t('subscriptions.own.modules')}</h2>
        {modules.length === 0 ? (
          <div className="rounded-xl border bg-card shadow-card">
            <EmptyState compact title={t('subscriptions.own.noModules')} />
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border bg-card shadow-card">
            <Table>
              <caption className="sr-only">{t('subscriptions.own.modules')}</caption>
              <TableHeader>
                <TableRow className="bg-muted/50 hover:bg-muted/50">
                  {COLUMNS.map((column) => (
                    <TableHead key={column} className="h-11 px-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:tracking-normal">
                      {t(column)}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {modules.map((module) => (
                  <TableRow key={module.code}>
                    <TableCell className="px-4 py-3">
                      <div className="font-medium">{module.name}</div>
                      <div className="ltr-isolate text-xs text-muted-foreground">{module.code}</div>
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <EntitledBadge entitled={module.entitled} />
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <ActivatedBadge enabled={module.enabled} />
                    </TableCell>
                    <TableCell className="px-4 py-3">
                      <AvailableBadge effective={module.effective} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>
    </div>
  )
}

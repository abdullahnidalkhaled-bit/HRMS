import { useTranslation } from 'react-i18next'
import { useLocale } from '@/contexts/LocaleContext'
import { formatDateTime } from '@/utils/format'

// The audit actions the subscription domain records, by their backend names (a name this build does not know is shown as a plain "Change", never as a raw code).
const ACTION_KEYS = {
  ORGANIZATION_SUBSCRIPTION_ASSIGNED: 'subscriptions.history.ORGANIZATION_SUBSCRIPTION_ASSIGNED',
  ORGANIZATION_SUBSCRIPTION_CHANGED: 'subscriptions.history.ORGANIZATION_SUBSCRIPTION_CHANGED',
  ORGANIZATION_SUBSCRIPTION_REMOVED: 'subscriptions.history.ORGANIZATION_SUBSCRIPTION_REMOVED',
  ORGANIZATION_SUBSCRIPTION_SUSPENDED: 'subscriptions.history.ORGANIZATION_SUBSCRIPTION_SUSPENDED',
  ORGANIZATION_SUBSCRIPTION_REACTIVATED: 'subscriptions.history.ORGANIZATION_SUBSCRIPTION_REACTIVATED',
  ORGANIZATION_MODULE_ENABLED: 'subscriptions.history.ORGANIZATION_MODULE_ENABLED',
  ORGANIZATION_MODULE_DISABLED: 'subscriptions.history.ORGANIZATION_MODULE_DISABLED',
  MODULE_EXCEPTION_GRANTED: 'subscriptions.history.MODULE_EXCEPTION_GRANTED',
  MODULE_EXCEPTION_REVOKED: 'subscriptions.history.MODULE_EXCEPTION_REVOKED',
}
const PLAN_ACTIONS = new Set(['ORGANIZATION_SUBSCRIPTION_ASSIGNED', 'ORGANIZATION_SUBSCRIPTION_CHANGED', 'ORGANIZATION_SUBSCRIPTION_REMOVED'])

/**
 * The append-only audit rows of a subscription or of one module (newest first): what happened, by whom, when and why. A plan assignment shows the plan code before and
 * after. `total` is the backend's count, so a partial page says so instead of passing for the whole history.
 */
export function HistoryList({ rows, total }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">{t('subscriptions.history.empty')}</p>

  return (
    <div className="space-y-2">
      <ul className="divide-y rounded-lg border bg-card">
        {rows.map((row) => (
          <li key={row.id} className="space-y-0.5 px-3 py-2.5 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="font-medium">{ACTION_KEYS[row.action] ? t(ACTION_KEYS[row.action]) : t('subscriptions.history.unknownAction')}</span>
              <time dateTime={row.createdAt} className="text-xs text-muted-foreground">
                {formatDateTime(row.createdAt, lang)}
              </time>
            </div>
            {PLAN_ACTIONS.has(row.action) && (
              <p className="text-muted-foreground">
                {t('subscriptions.history.planChange', {
                  from: row.before?.planCode ?? t('subscriptions.history.noPlan'),
                  to: row.after?.planCode ?? t('subscriptions.history.noPlan'),
                })}
              </p>
            )}
            {row.actor && <p className="text-xs text-muted-foreground">{t('subscriptions.history.by', { name: row.actor.name })}</p>}
            {row.reason && <p className="text-xs text-muted-foreground">{t('subscriptions.history.reason', { reason: row.reason })}</p>}
          </li>
        ))}
      </ul>
      {total > rows.length && <p className="text-xs text-muted-foreground">{t('subscriptions.history.partial', { shown: rows.length, total })}</p>}
    </div>
  )
}

import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'

/**
 * The rules, always on screen where a plan or a module is shown (never hidden behind a tooltip): a plan activates nothing, an exception only entitles, a module is
 * available only when entitled AND activated, a suspension makes every optional module unavailable. An ADMIN does not see exceptions, so their copy leaves that rule out.
 */
export function SubscriptionExplainer({ audience = 'platform' }) {
  const { t } = useTranslation()
  return (
    <Alert title={t('subscriptions.explain.title')}>
      <ul className="mt-1 list-disc space-y-1 ps-5">
        <li>{t('subscriptions.explain.plan')}</li>
        {audience === 'platform' && <li>{t('subscriptions.explain.exception')}</li>}
        <li>{t('subscriptions.explain.available')}</li>
        <li>{t('subscriptions.explain.suspension')}</li>
      </ul>
    </Alert>
  )
}

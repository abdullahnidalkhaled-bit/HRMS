import { useTranslation } from 'react-i18next'
import { Pill } from '@/components/common/Badges'

// The five facts about a module are shown SEPARATELY, each in words: what the plan includes, whether an exception grants it, whether the organization is ENTITLED, whether
// it is ACTIVATED, and whether it is AVAILABLE. Only the backend's verdicts (`entitled`, `enabled`, `effective`) say yes: a verdict that is not exactly `true` shows "no".

function StatePill({ value, tone, onLabel, offLabel }) {
  const on = value === true
  return (
    <Pill tone={on ? tone : 'neutral'} dot={on}>
      {on ? onLabel : offLabel}
    </Pill>
  )
}

export function IncludedBadge({ included }) {
  const { t } = useTranslation()
  return <StatePill value={included} tone="info" onLabel={t('subscriptions.badge.included')} offLabel={t('subscriptions.badge.notIncluded')} />
}

export function ExceptionBadge({ granted }) {
  const { t } = useTranslation()
  return <StatePill value={granted} tone="warning" onLabel={t('subscriptions.badge.exception')} offLabel={t('subscriptions.badge.noException')} />
}

export function EntitledBadge({ entitled }) {
  const { t } = useTranslation()
  return <StatePill value={entitled} tone="teal" onLabel={t('subscriptions.badge.entitled')} offLabel={t('subscriptions.badge.notEntitled')} />
}

export function ActivatedBadge({ enabled }) {
  const { t } = useTranslation()
  return <StatePill value={enabled} tone="navy" onLabel={t('subscriptions.badge.activated')} offLabel={t('subscriptions.badge.notActivated')} />
}

/** `effective` = entitled AND activated, decided by the database: the only meaning of "available". */
export function AvailableBadge({ effective }) {
  const { t } = useTranslation()
  return <StatePill value={effective} tone="success" onLabel={t('subscriptions.badge.available')} offLabel={t('subscriptions.badge.unavailable')} />
}

/** The module is withdrawn from the catalog (inactive): available to nobody whatever else is true. */
export function NotOfferedBadge() {
  const { t } = useTranslation()
  return <Pill tone="danger">{t('subscriptions.badge.notOffered')}</Pill>
}

const STATUS_KEYS = { ACTIVE: 'subscriptions.status.ACTIVE', SUSPENDED: 'subscriptions.status.SUSPENDED' }

/** ACTIVE / SUSPENDED, or "No subscription" when the organization has none (status null). */
export function SubscriptionStatusBadge({ status }) {
  const { t } = useTranslation()
  if (!status) return <Pill tone="neutral">{t('subscriptions.status.none')}</Pill>
  return (
    <Pill tone={status === 'ACTIVE' ? 'success' : 'warning'} dot>
      {STATUS_KEYS[status] ? t(STATUS_KEYS[status]) : status}
    </Pill>
  )
}

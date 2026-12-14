import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { sessionZone } from '@/utils/dates'
import { formatDateTime } from '@/utils/format'

const tones = {
  neutral: 'bg-muted text-muted-foreground',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-destructive',
  info: 'bg-info-soft text-brand',
  teal: 'bg-teal-soft text-teal',
  navy: 'bg-primary/10 text-primary dark:bg-primary/25 dark:text-foreground',
}

/** A compact status pill. The text is always present (colour is never the only signal). */
export function Pill({ tone = 'neutral', dot = false, className, children, ...props }) {
  return (
    <span
      {...props}
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium',
        tones[tone],
        className,
      )}
    >
      {dot && <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />}
      {children}
    </span>
  )
}

export function ActiveBadge({ active }) {
  const { t } = useTranslation()
  return (
    <Pill tone={active ? 'success' : 'neutral'} dot>
      {active ? t('common.active') : t('common.inactive')}
    </Pill>
  )
}

/** Whether an Organization has finished its setup (its first unit exists). Both states say it in words. */
export function SetupBadge({ complete }) {
  const { t } = useTranslation()
  return (
    <Pill tone={complete ? 'success' : 'warning'} dot>
      {complete ? t('organizations.setupComplete') : t('organizations.setupPending')}
    </Pill>
  )
}

const roleTone = { SUPER_ADMIN: 'teal', ADMIN: 'navy', MANAGER: 'info', EMPLOYEE: 'neutral' }

export function RoleBadge({ role }) {
  const { t } = useTranslation()
  return <Pill tone={roleTone[role] ?? 'neutral'}>{t(`roles.${role}`, { defaultValue: role })}</Pill>
}

/** Badges describing how an attendance session ended. */
export function SessionBadges({ session }) {
  const { t, i18n } = useTranslation()
  const open = !session.checkOutAt
  // what the backend tells us about a correction: WHEN (correctedAt). Who and why live in the audit log, which has no read API.
  const correctedTitle = session.correctedAt
    ? t('attendance.correctedAtTitle', { time: formatDateTime(session.correctedAt, i18n.language, sessionZone(session)) })
    : undefined
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {open && (
        <Pill tone="teal" dot>
          {t('attendance.status.open')}
        </Pill>
      )}
      {!open && !session.autoClosed && !session.correctedAt && <Pill tone="neutral">{t('attendance.status.closed')}</Pill>}
      {session.autoClosed && <Pill tone="warning">{t('attendance.status.autoClosed')}</Pill>}
      {session.correctedAt && (
        <Pill tone="info" title={correctedTitle}>
          {t('attendance.status.corrected')}
        </Pill>
      )}
    </div>
  )
}

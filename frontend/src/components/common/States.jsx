import { AlertTriangle, Inbox, Lock, RefreshCw, SearchX, ServerCrash, WifiOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { getErrorMessage, isForbidden, isNetworkError } from '@/utils/errors'

function StateShell({ icon: Icon, tone = 'muted', title, description, children, className, compact }) {
  const tones = {
    muted: 'bg-muted text-muted-foreground',
    danger: 'bg-danger-soft text-destructive',
    warning: 'bg-warning-soft text-warning',
  }
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center',
        compact ? 'gap-2 px-4 py-8' : 'gap-3 px-6 py-14',
        className,
      )}
    >
      <div className={cn('flex size-12 items-center justify-center rounded-full', tones[tone])}>
        <Icon className="size-6" aria-hidden="true" />
      </div>
      <div className="max-w-md space-y-1">
        <p className="text-base font-semibold text-foreground">{title}</p>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {children}
    </div>
  )
}

/** Nothing to show (no data yet, or the filters match nothing). */
export function EmptyState({ title, description, action, filtered = false, compact, className }) {
  return (
    <StateShell
      icon={filtered ? SearchX : Inbox}
      title={title}
      description={description}
      compact={compact}
      className={className}
    >
      {action}
    </StateShell>
  )
}

/** The signed-in user may not see this (HTTP 403 from the backend, or a route their role cannot open). */
export function AccessDenied({ description, compact, className, children }) {
  const { t } = useTranslation()
  return (
    <StateShell
      icon={Lock}
      tone="warning"
      title={t('states.accessDeniedTitle')}
      description={description ?? t('states.accessDeniedText')}
      compact={compact}
      className={className}
    >
      {children}
    </StateShell>
  )
}

/**
 * A failed request. Picks the right presentation: access denied (403), server unreachable, or the translated message
 * of the backend's error code, with the request id the user can quote to support.
 */
export function ErrorState({ error, onRetry, retrying, compact, className }) {
  const { t } = useTranslation()

  if (isForbidden(error)) return <AccessDenied compact={compact} className={className} />

  const network = isNetworkError(error)
  return (
    <StateShell
      icon={network ? WifiOff : error?.status >= 500 ? ServerCrash : AlertTriangle}
      tone="danger"
      title={network ? t('states.networkTitle') : t('states.errorTitle')}
      description={getErrorMessage(error)}
      compact={compact}
      className={className}
    >
      {error?.requestId && (
        <p className="text-xs text-muted-foreground">
          {t('states.requestId')}: <span className="ltr-isolate font-mono">{error.requestId}</span>
        </p>
      )}
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
          <RefreshCw className={cn('size-4', retrying && 'animate-spin')} aria-hidden="true" />
          {t('common.retry')}
        </Button>
      )}
    </StateShell>
  )
}

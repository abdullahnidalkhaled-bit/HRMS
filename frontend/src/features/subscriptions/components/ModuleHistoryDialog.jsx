import { useTranslation } from 'react-i18next'
import { ErrorState } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useLocale } from '@/contexts/LocaleContext'
import { HistoryList } from '@/features/subscriptions/components/HistoryList'
import { useModuleExceptions, useModuleHistory } from '@/features/subscriptions/hooks'
import { showsQueryError } from '@/utils/errors'
import { formatDateTime } from '@/utils/format'

const FIRST_PAGE = { page: 1, limit: 20 }

function Activations({ organizationId, code }) {
  const query = useModuleHistory(organizationId, code, FIRST_PAGE)
  if (showsQueryError(query)) return <ErrorState compact error={query.error} onRetry={() => query.refetch()} retrying={query.isFetching} />
  if (query.isPending) return <Skeleton className="h-16 w-full" />
  return <HistoryList rows={query.data.data} total={query.data.meta.total} />
}

function Exceptions({ organizationId, code }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const query = useModuleExceptions(organizationId, code, FIRST_PAGE) // no `status`: the backend's default is every grant, revoked ones included
  if (showsQueryError(query)) return <ErrorState compact error={query.error} onRetry={() => query.refetch()} retrying={query.isFetching} />
  if (query.isPending) return <Skeleton className="h-16 w-full" />
  const rows = query.data.data
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">{t('subscriptions.history.empty')}</p>

  return (
    <ul className="divide-y rounded-lg border bg-card">
      {rows.map((exception) => (
        <li key={exception.id} className="space-y-0.5 px-3 py-2.5 text-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className="font-medium">{t('subscriptions.history.MODULE_EXCEPTION_GRANTED')}</span>
            <time dateTime={exception.createdAt} className="text-xs text-muted-foreground">
              {formatDateTime(exception.createdAt, lang)}
            </time>
          </div>
          {exception.grantedBy && <p className="text-xs text-muted-foreground">{t('subscriptions.history.by', { name: exception.grantedBy.name })}</p>}
          <p className="text-xs text-muted-foreground">{t('subscriptions.history.reason', { reason: exception.reason })}</p>
          {exception.revokedAt && (
            <p className="text-xs text-muted-foreground">
              {t('subscriptions.history.revoked', {
                date: formatDateTime(exception.revokedAt, lang),
                name: exception.revokedBy?.name ?? '—',
                reason: exception.revokeReason ?? '—',
              })}
            </p>
          )}
        </li>
      ))}
    </ul>
  )
}

/** What happened to one module of one Organization: its activations and deactivations, and every exception granted for it (who, why, when, and the revocation). */
export function ModuleHistoryDialog({ organization, module, open, onOpenChange }) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('subscriptions.history.moduleTitle', { module: module.name })}</DialogTitle>
          <DialogDescription>{t('subscriptions.history.moduleText')}</DialogDescription>
        </DialogHeader>
        {open && (
          <div className="space-y-5">
            <section className="space-y-2" aria-label={t('subscriptions.history.activations')}>
              <h4 className="text-sm font-semibold">{t('subscriptions.history.activations')}</h4>
              <Activations organizationId={organization.id} code={module.code} />
            </section>
            <section className="space-y-2" aria-label={t('subscriptions.history.exceptions')}>
              <h4 className="text-sm font-semibold">{t('subscriptions.history.exceptions')}</h4>
              <Exceptions organizationId={organization.id} code={module.code} />
            </section>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

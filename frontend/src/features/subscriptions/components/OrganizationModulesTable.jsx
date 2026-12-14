import { useState } from 'react'
import { Gift, History, MoreHorizontal, Power, PowerOff, ShieldOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { EmptyState } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useLocale } from '@/contexts/LocaleContext'
import { DeactivateModuleDialog } from '@/features/subscriptions/components/DeactivateModuleDialog'
import { ModuleExceptionDialog } from '@/features/subscriptions/components/ModuleExceptionDialog'
import { ModuleHistoryDialog } from '@/features/subscriptions/components/ModuleHistoryDialog'
import {
  ActivatedBadge,
  AvailableBadge,
  EntitledBadge,
  ExceptionBadge,
  IncludedBadge,
  NotOfferedBadge,
} from '@/features/subscriptions/components/SubscriptionBadges'
import { useSetOrganizationModule } from '@/features/subscriptions/hooks'
import { getErrorMessage } from '@/utils/errors'
import { formatDateTime } from '@/utils/format'

// One column per fact, in the order the rules are read: the plan, the exception, entitled, activated, available.
const COLUMNS = [
  'subscriptions.modules.module',
  'subscriptions.modules.planIncludes',
  'subscriptions.modules.exception',
  'subscriptions.modules.entitled',
  'subscriptions.modules.activated',
  'subscriptions.modules.available',
]

/**
 * The modules of one Organization for a SUPER_ADMIN, with the five facts in SEPARATE columns: what the plan includes, the exception, ENTITLED, ACTIVATED and AVAILABLE.
 * Only `effective` (entitled AND activated, the database's verdict) means available: a plan that lists a module does not make it so. Activation is offered only for a
 * module the Organization is entitled to; deactivation always. `subscription.modules` is the answer of GET /organizations/:id/subscription.
 */
export function OrganizationModulesTable({ organization, subscription }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const setModule = useSetOrganizationModule()
  const [deactivating, setDeactivating] = useState(null)
  const [exception, setException] = useState(null) // { module, mode: 'grant' | 'revoke' }
  const [historyOf, setHistoryOf] = useState(null)
  const modules = subscription.modules

  const activate = (module) =>
    setModule.mutate(
      { organizationId: organization.id, code: module.code, isEnabled: true },
      {
        onSuccess: () => toast.success(t('subscriptions.modules.activatedToast', { module: module.name, name: organization.name })),
        onError: (error) => toast.error(getErrorMessage(error)),
      },
    )

  if (modules.length === 0) {
    return (
      <div className="rounded-xl border bg-card shadow-card">
        <EmptyState compact title={t('subscriptions.modules.emptyTitle')} description={t('subscriptions.modules.emptyText')} />
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-xl border bg-card shadow-card">
      <Table>
        <caption className="sr-only">{t('subscriptions.modules.title')}</caption>
        <TableHeader>
          <TableRow className="bg-muted/50 hover:bg-muted/50">
            {COLUMNS.map((column) => (
              <TableHead key={column} className="h-11 px-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:tracking-normal">
                {t(column)}
              </TableHead>
            ))}
            <TableHead className="h-11 w-12 px-4">
              <span className="sr-only">{t('subscriptions.modules.actions')}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {modules.map((module) => {
            const entitled = module.entitled === true
            const enabled = module.enabled === true
            const granted = Boolean(module.activeException)
            const offered = module.catalogActive !== false
            return (
              <TableRow key={module.code} className="align-top">
                <TableCell className="space-y-1 px-4 py-3">
                  <div className="font-medium">{module.name}</div>
                  <div className="ltr-isolate text-xs text-muted-foreground">{module.code}</div>
                  {!offered && <NotOfferedBadge />}
                </TableCell>
                <TableCell className="px-4 py-3">
                  <IncludedBadge included={module.planIncludes} />
                </TableCell>
                <TableCell className="space-y-1 px-4 py-3">
                  <ExceptionBadge granted={granted} />
                  {granted && (
                    <div className="max-w-56 space-y-0.5 whitespace-normal text-xs text-muted-foreground">
                      <p className="break-words">{module.activeException.reason}</p>
                      <p>
                        {t('subscriptions.modules.exceptionBy', {
                          name: module.activeException.grantedBy?.name ?? '—',
                          date: formatDateTime(module.activeException.createdAt, lang),
                        })}
                      </p>
                    </div>
                  )}
                </TableCell>
                <TableCell className="px-4 py-3">
                  <EntitledBadge entitled={entitled} />
                </TableCell>
                <TableCell className="space-y-1 px-4 py-3">
                  <ActivatedBadge enabled={enabled} />
                  {enabled && module.activatedAt && (
                    <p className="text-xs text-muted-foreground">{t('subscriptions.modules.activatedSince', { date: formatDateTime(module.activatedAt, lang) })}</p>
                  )}
                  {!entitled && !enabled && <p className="max-w-48 whitespace-normal text-xs text-muted-foreground">{t('subscriptions.modules.needsEntitlement')}</p>}
                </TableCell>
                <TableCell className="px-4 py-3">
                  <AvailableBadge effective={module.effective} />
                </TableCell>
                <TableCell className="px-4 py-3">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" disabled={setModule.isPending} aria-label={t('subscriptions.modules.actionsFor', { name: module.name })}>
                        <MoreHorizontal className="size-4" aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-52">
                      {entitled && !enabled && (
                        <DropdownMenuItem onSelect={() => activate(module)}>
                          <Power className="size-4" aria-hidden="true" />
                          {t('subscriptions.modules.activate')}
                        </DropdownMenuItem>
                      )}
                      {enabled && (
                        <DropdownMenuItem variant="destructive" onSelect={() => setDeactivating(module)}>
                          <PowerOff className="size-4" aria-hidden="true" />
                          {t('subscriptions.modules.deactivate')}
                        </DropdownMenuItem>
                      )}
                      {granted ? (
                        <DropdownMenuItem onSelect={() => setException({ module, mode: 'revoke' })}>
                          <ShieldOff className="size-4" aria-hidden="true" />
                          {t('subscriptions.modules.revoke')}
                        </DropdownMenuItem>
                      ) : (
                        offered && (
                          <DropdownMenuItem onSelect={() => setException({ module, mode: 'grant' })}>
                            <Gift className="size-4" aria-hidden="true" />
                            {t('subscriptions.modules.grant')}
                          </DropdownMenuItem>
                        )
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={() => setHistoryOf(module)}>
                        <History className="size-4" aria-hidden="true" />
                        {t('subscriptions.modules.history')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>

      {deactivating && (
        <DeactivateModuleDialog organization={organization} module={deactivating} open onOpenChange={(open) => !open && setDeactivating(null)} />
      )}
      {exception && (
        <ModuleExceptionDialog
          organization={organization}
          module={exception.module}
          mode={exception.mode}
          open
          onOpenChange={(open) => !open && setException(null)}
        />
      )}
      {historyOf && <ModuleHistoryDialog organization={organization} module={historyOf} open onOpenChange={(open) => !open && setHistoryOf(null)} />}
    </div>
  )
}

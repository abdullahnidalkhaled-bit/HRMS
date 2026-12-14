import { useState } from 'react'
import { MoreHorizontal, Pencil, Plus, SlidersHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActiveBadge } from '@/components/common/Badges'
import { DataTable } from '@/components/common/DataTable'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { SimpleSelect } from '@/components/common/SimpleSelect'
import { EmptyState, ErrorState } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { PlanFormDialog } from '@/features/subscriptions/components/PlanFormDialog'
import { PlanModulesDialog } from '@/features/subscriptions/components/PlanModulesDialog'
import { usePlans } from '@/features/subscriptions/hooks'
import { useListParams } from '@/hooks/useListParams'
import { showsQueryError } from '@/utils/errors'

const FILTERS = ['status']

/**
 * Subscription plans (GET/POST/PATCH /api/subscription-plans, PUT .../modules/:code): SUPER_ADMIN only (route guarded in App.jsx; the backend refuses anybody else).
 * A plan lists the modules an organization is entitled to; it activates nothing, and an inactive plan cannot be assigned. Plans are never deleted.
 */
export default function PlansPage() {
  const { t } = useTranslation()
  const { page, limit, filters, set, clear, hasFilters } = useListParams(FILTERS)
  const query = usePlans({ page, limit, isActive: filters.status === 'active' ? true : filters.status === 'inactive' ? false : undefined })
  const [formState, setFormState] = useState({ open: false, plan: null })
  const [modulesPlanId, setModulesPlanId] = useState(null)
  const rows = query.data?.data
  const modulesPlan = rows?.find((plan) => plan.id === modulesPlanId) ?? null // the CURRENT plan of the list, so the switches follow each answer

  const columns = [
    { id: 'code', header: t('subscriptions.plans.code'), mobile: 'title', cell: (p) => <span className="ltr-isolate font-mono text-xs font-medium">{p.code}</span> },
    {
      id: 'name',
      header: t('subscriptions.plans.name'),
      cell: (p) => (
        <div className="min-w-0">
          <p className="font-medium">{p.name}</p>
          {p.description && <p className="max-w-md text-xs text-muted-foreground">{p.description}</p>}
        </div>
      ),
    },
    {
      id: 'modules',
      header: t('subscriptions.plans.modules'),
      cell: (p) =>
        p.moduleCodes.length === 0 ? (
          <span className="text-muted-foreground">{t('subscriptions.plans.noModules')}</span>
        ) : (
          <div className="space-y-0.5">
            <p className="text-sm">{t('subscriptions.plans.moduleCount', { count: p.moduleCodes.length })}</p>
            <p className="ltr-isolate text-xs text-muted-foreground">{p.moduleCodes.join(', ')}</p>
          </div>
        ),
    },
    { id: 'status', header: t('common.status'), cell: (p) => <ActiveBadge active={p.isActive} /> },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      mobile: 'actions',
      headerClassName: 'w-12',
      cell: (p) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t('subscriptions.plans.actionsFor', { name: p.name })}>
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuItem onSelect={() => setFormState({ open: true, plan: p })}>
              <Pencil className="size-4" aria-hidden="true" />
              {t('subscriptions.plans.edit')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setModulesPlanId(p.id)}>
              <SlidersHorizontal className="size-4" aria-hidden="true" />
              {t('subscriptions.plans.manageModules')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ]

  const empty = hasFilters ? (
    <EmptyState
      filtered
      title={t('subscriptions.plans.noResultsTitle')}
      description={t('subscriptions.plans.noResultsText')}
      action={
        <Button variant="outline" size="sm" onClick={clear}>
          {t('common.clearFilters')}
        </Button>
      }
    />
  ) : (
    <EmptyState
      title={t('subscriptions.plans.emptyTitle')}
      description={t('subscriptions.plans.emptyText')}
      action={
        <Button size="sm" onClick={() => setFormState({ open: true, plan: null })}>
          <Plus className="size-4" aria-hidden="true" />
          {t('subscriptions.plans.add')}
        </Button>
      }
    />
  )

  return (
    <>
      <PageHeader
        title={t('subscriptions.plans.title')}
        description={t('subscriptions.plans.subtitle')}
        actions={
          <Button onClick={() => setFormState({ open: true, plan: null })}>
            <Plus className="size-4" aria-hidden="true" />
            {t('subscriptions.plans.add')}
          </Button>
        }
      />

      <div className="grid gap-3 rounded-xl border bg-card p-4 shadow-card sm:max-w-xs">
        <SimpleSelect
          value={filters.status}
          onChange={(status) => set({ status })}
          options={[
            { value: 'active', label: t('common.active') },
            { value: 'inactive', label: t('common.inactive') },
          ]}
          emptyLabel={t('subscriptions.plans.allStatuses')}
          aria-label={t('subscriptions.plans.statusFilter')}
        />
      </div>

      {showsQueryError(query) ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      ) : (
        <div className={query.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={query.isFetching}>
          <DataTable columns={columns} rows={rows} getRowKey={(p) => p.id} loading={query.isLoading} empty={empty} caption={t('subscriptions.plans.title')} />
        </div>
      )}

      <Pagination meta={query.data?.meta} loading={query.isFetching} onPageChange={(p) => set({ page: p })} onLimitChange={(l) => set({ limit: l })} />

      <PlanFormDialog open={formState.open} plan={formState.plan} onOpenChange={(open) => setFormState((s) => ({ ...s, open }))} />
      <PlanModulesDialog plan={modulesPlan} open={Boolean(modulesPlan)} onOpenChange={(open) => !open && setModulesPlanId(null)} />
    </>
  )
}

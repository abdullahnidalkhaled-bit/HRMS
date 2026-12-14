import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Building2, Eye, MoreHorizontal, Pencil, Plus, Power, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActiveBadge, SetupBadge } from '@/components/common/Badges'
import { DataTable } from '@/components/common/DataTable'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { SearchInput } from '@/components/common/SearchInput'
import { SimpleSelect } from '@/components/common/SimpleSelect'
import { EmptyState, ErrorState } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useLocale } from '@/contexts/LocaleContext'
import { OrganizationFormDialog } from '@/features/organizations/components/OrganizationFormDialog'
import { OrganizationStatusDialog } from '@/features/organizations/components/OrganizationStatusDialog'
import { useOrganizations } from '@/features/organizations/hooks'
import { useDebounce } from '@/hooks/useDebounce'
import { useListParams } from '@/hooks/useListParams'
import { showsQueryError } from '@/utils/errors'
import { formatDate, formatNumber } from '@/utils/format'

const FILTERS = ['q', 'status', 'setup']

/** Organizations (GET/POST/PATCH /api/organizations): SUPER_ADMIN only. The route is guarded in App.jsx; the backend refuses anybody else. */
export default function OrganizationsPage() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { page, limit, filters, set, clear, hasFilters } = useListParams(FILTERS)
  const [search, setSearch] = useState(filters.q)
  const debouncedSearch = useDebounce(search)
  useEffect(() => {
    if (debouncedSearch.trim() !== filters.q) set({ q: debouncedSearch.trim() })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch])

  const query = useOrganizations({
    page,
    limit,
    search: filters.q,
    isActive: filters.status === 'active' ? true : filters.status === 'inactive' ? false : undefined,
    setupComplete: filters.setup === 'complete' ? true : filters.setup === 'pending' ? false : undefined,
  })

  const [formState, setFormState] = useState({ open: false, organization: null })
  const [statusOrganization, setStatusOrganization] = useState(null)
  const total = query.data?.meta.total

  const columns = [
    {
      id: 'name',
      header: t('organizations.name'),
      mobile: 'title',
      cell: (o) => (
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Building2 className="size-4" aria-hidden="true" />
          </span>
          <Link to={`/organizations/${o.id}`} className="block truncate font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring">
            {o.name}
          </Link>
        </div>
      ),
    },
    { id: 'status', header: t('common.status'), cell: (o) => <ActiveBadge active={o.isActive} /> },
    { id: 'setup', header: t('organizations.setupState'), cell: (o) => <SetupBadge complete={o.setupComplete} /> },
    { id: 'created', header: t('common.created'), cell: (o) => <span className="whitespace-nowrap text-muted-foreground">{formatDate(o.createdAt, lang)}</span> },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      mobile: 'actions',
      headerClassName: 'w-12',
      cell: (o) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t('organizations.actionsFor', { name: o.name })}>
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            <DropdownMenuItem asChild>
              <Link to={`/organizations/${o.id}`}>
                <Eye className="size-4" aria-hidden="true" />
                {t('common.viewDetails')}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setFormState({ open: true, organization: o })}>
              <Pencil className="size-4" aria-hidden="true" />
              {t('organizations.rename')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant={o.isActive ? 'destructive' : 'default'} onSelect={() => setStatusOrganization(o)}>
              <Power className="size-4" aria-hidden="true" />
              {o.isActive ? t('organizations.deactivate') : t('organizations.activate')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ]

  const empty = hasFilters ? (
    <EmptyState
      filtered
      title={t('organizations.noResultsTitle')}
      description={t('organizations.noResultsText')}
      action={
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setSearch('')
            clear()
          }}
        >
          {t('common.clearFilters')}
        </Button>
      }
    />
  ) : (
    <EmptyState
      title={t('organizations.emptyTitle')}
      description={t('organizations.emptyText')}
      action={
        <Button size="sm" onClick={() => setFormState({ open: true, organization: null })}>
          <Plus className="size-4" aria-hidden="true" />
          {t('organizations.add')}
        </Button>
      }
    />
  )

  return (
    <>
      <PageHeader
        title={t('organizations.title')}
        description={total !== undefined ? `${t('organizations.subtitle')} · ${t('organizations.count', { count: formatNumber(total, lang) })}` : t('organizations.subtitle')}
        actions={
          <Button onClick={() => setFormState({ open: true, organization: null })}>
            <Plus className="size-4" aria-hidden="true" />
            {t('organizations.add')}
          </Button>
        }
      />

      <div className="grid gap-3 rounded-xl border bg-card p-4 shadow-card sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_repeat(2,minmax(0,1fr))_auto]">
        <SearchInput value={search} onChange={setSearch} placeholder={t('organizations.searchPlaceholder')} className="sm:col-span-2 lg:col-span-1" />
        <SimpleSelect
          value={filters.status}
          onChange={(status) => set({ status })}
          options={[
            { value: 'active', label: t('common.active') },
            { value: 'inactive', label: t('common.inactive') },
          ]}
          emptyLabel={t('users.allStatuses')}
          aria-label={t('common.status')}
        />
        <SimpleSelect
          value={filters.setup}
          onChange={(setup) => set({ setup })}
          options={[
            { value: 'complete', label: t('organizations.setupComplete') },
            { value: 'pending', label: t('organizations.setupPending') },
          ]}
          emptyLabel={t('organizations.allSetupStates')}
          aria-label={t('organizations.setupState')}
        />
        {hasFilters && (
          <Button
            variant="ghost"
            onClick={() => {
              setSearch('')
              clear()
            }}
            className="text-muted-foreground"
          >
            <X className="size-4" aria-hidden="true" />
            {t('common.clear')}
          </Button>
        )}
      </div>

      {showsQueryError(query) ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      ) : (
        <div className={query.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={query.isFetching}>
          <DataTable columns={columns} rows={query.data?.data} getRowKey={(o) => o.id} loading={query.isLoading} empty={empty} caption={t('organizations.title')} />
        </div>
      )}

      <Pagination meta={query.data?.meta} loading={query.isFetching} onPageChange={(p) => set({ page: p })} onLimitChange={(l) => set({ limit: l })} />

      <OrganizationFormDialog
        open={formState.open}
        organization={formState.organization}
        onOpenChange={(open) => setFormState((s) => ({ ...s, open }))}
      />
      <OrganizationStatusDialog organization={statusOrganization} open={Boolean(statusOrganization)} onOpenChange={(open) => !open && setStatusOrganization(null)} />
    </>
  )
}

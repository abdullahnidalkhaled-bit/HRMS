import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Eye, KeyRound, MoreHorizontal, Pencil, Plus, UserCheck, UserX, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActiveBadge, Pill, RoleBadge } from '@/components/common/Badges'
import { DataTable } from '@/components/common/DataTable'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { SearchInput } from '@/components/common/SearchInput'
import { SimpleSelect } from '@/components/common/SimpleSelect'
import { EmptyState, ErrorState } from '@/components/common/States'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useAuth } from '@/contexts/AuthContext'
import { useLocale } from '@/contexts/LocaleContext'
import { UnitSelect } from '@/features/org-units/components/UnitSelect'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { ResetPasswordDialog } from '@/features/users/components/ResetPasswordDialog'
import { UserFormDialog } from '@/features/users/components/UserFormDialog'
import { UserStatusDialog } from '@/features/users/components/UserStatusDialog'
import { useUsers } from '@/features/users/hooks'
import { useDebounce } from '@/hooks/useDebounce'
import { useListParams } from '@/hooks/useListParams'
import { usePermissions } from '@/hooks/usePermissions'
import { formatDate, formatNumber } from '@/utils/format'
import { ROLES } from '@/utils/permissions'

const FILTERS = ['q', 'role', 'status', 'unit']

export default function UsersPage() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { user: me } = useAuth()
  const { can } = usePermissions()
  const canManage = can('users:manage')
  const units = useUnitDirectory()

  const { page, limit, filters, set, clear, hasFilters } = useListParams(FILTERS)
  const [search, setSearch] = useState(filters.q)
  const debouncedSearch = useDebounce(search)
  useEffect(() => {
    if (debouncedSearch.trim() !== filters.q) set({ q: debouncedSearch.trim() })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch])

  const query = useUsers({
    page,
    limit,
    search: filters.q,
    role: filters.role,
    isActive: filters.status === 'active' ? true : filters.status === 'inactive' ? false : undefined,
    orgUnitId: filters.unit,
  })

  const [formState, setFormState] = useState({ open: false, user: null })
  const [resetUser, setResetUser] = useState(null)
  const [statusUser, setStatusUser] = useState(null)

  const rows = query.data?.data
  const total = query.data?.meta.total

  const columns = [
    {
      id: 'user',
      header: t('users.user'),
      mobile: 'title',
      cell: (u) => (
        <div className="flex min-w-0 items-center gap-3">
          <UserAvatar name={u.name} seed={u.id} />
          <div className="min-w-0">
            <Link to={`/users/${u.id}`} className="block truncate font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring">
              {u.name}
              {u.id === me.id && <span className="ms-2 text-xs font-normal text-muted-foreground">({t('common.you')})</span>}
            </Link>
            <p className="ltr-isolate max-w-full truncate text-xs text-muted-foreground">{u.email}</p>
          </div>
        </div>
      ),
    },
    { id: 'role', header: t('common.role'), cell: (u) => <RoleBadge role={u.role} /> },
    {
      id: 'unit',
      header: t('users.orgUnit'),
      cell: (u) => units.byId.get(u.orgUnitId)?.name ?? <span className="text-muted-foreground">{u.orgUnitId ? '…' : t('common.noUnit')}</span>,
    },
    {
      id: 'status',
      header: t('common.status'),
      cell: (u) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <ActiveBadge active={u.isActive} />
          {u.mustChangePassword && <Pill tone="warning">{t('users.passwordChangePending')}</Pill>}
        </div>
      ),
    },
    { id: 'created', header: t('common.created'), cell: (u) => <span className="whitespace-nowrap text-muted-foreground">{formatDate(u.createdAt, lang)}</span> },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      mobile: 'actions',
      headerClassName: 'w-12',
      cell: (u) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t('users.actionsFor', { name: u.name })}>
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            <DropdownMenuItem asChild>
              <Link to={`/users/${u.id}`}>
                <Eye className="size-4" aria-hidden="true" />
                {t('common.viewDetails')}
              </Link>
            </DropdownMenuItem>
            {canManage && (
              <>
                <DropdownMenuItem onSelect={() => setFormState({ open: true, user: u })}>
                  <Pencil className="size-4" aria-hidden="true" />
                  {t('common.edit')}
                </DropdownMenuItem>
                {u.id !== me.id && (
                  <DropdownMenuItem onSelect={() => setResetUser(u)}>
                    <KeyRound className="size-4" aria-hidden="true" />
                    {t('users.resetPassword')}
                  </DropdownMenuItem>
                )}
                {u.id !== me.id && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant={u.isActive ? 'destructive' : 'default'} onSelect={() => setStatusUser(u)}>
                      {u.isActive ? <UserX className="size-4" aria-hidden="true" /> : <UserCheck className="size-4" aria-hidden="true" />}
                      {u.isActive ? t('users.deactivate') : t('users.activate')}
                    </DropdownMenuItem>
                  </>
                )}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ]

  const empty = hasFilters ? (
    <EmptyState
      filtered
      title={t('users.noResultsTitle')}
      description={t('users.noResultsText')}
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
      title={t('users.emptyTitle')}
      description={t('users.emptyText')}
      action={
        canManage && (
          <Button size="sm" onClick={() => setFormState({ open: true, user: null })}>
            <Plus className="size-4" aria-hidden="true" />
            {t('users.add')}
          </Button>
        )
      }
    />
  )

  return (
    <>
      <PageHeader
        title={t('users.title')}
        description={
          total !== undefined
            ? `${t(canManage ? 'users.subtitleAdmin' : 'users.subtitleManager')} · ${t('users.count', { count: formatNumber(total, lang) })}`
            : t(canManage ? 'users.subtitleAdmin' : 'users.subtitleManager')
        }
        actions={
          canManage && (
            <Button onClick={() => setFormState({ open: true, user: null })}>
              <Plus className="size-4" aria-hidden="true" />
              {t('users.add')}
            </Button>
          )
        }
      />

      {/* filters */}
      <div className="grid gap-3 rounded-xl border bg-card p-4 shadow-card sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))_auto]">
        <SearchInput value={search} onChange={setSearch} placeholder={t('users.searchPlaceholder')} className="sm:col-span-2 lg:col-span-1" />
        <SimpleSelect
          value={filters.role}
          onChange={(role) => set({ role })}
          options={ROLES.map((role) => ({ value: role, label: t(`roles.${role}`) }))}
          emptyLabel={t('users.allRoles')}
          aria-label={t('common.role')}
        />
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
        <UnitSelect
          units={units.flat}
          value={filters.unit}
          onChange={(unit) => set({ unit })}
          emptyLabel={t('users.allUnits')}
          aria-label={t('users.orgUnit')}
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

      {query.isError && !query.data ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      ) : (
        <div className={query.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={query.isFetching}>
          <DataTable columns={columns} rows={rows} getRowKey={(u) => u.id} loading={query.isLoading} empty={empty} caption={t('users.title')} />
        </div>
      )}

      <Pagination meta={query.data?.meta} loading={query.isFetching} onPageChange={(p) => set({ page: p })} onLimitChange={(l) => set({ limit: l })} />

      {canManage && (
        <>
          <UserFormDialog key={formState.user?.id ?? 'new'} open={formState.open} user={formState.user} onOpenChange={(open) => setFormState((s) => ({ ...s, open }))} />
          <ResetPasswordDialog user={resetUser} open={Boolean(resetUser)} onOpenChange={(open) => !open && setResetUser(null)} />
          <UserStatusDialog user={statusUser} open={Boolean(statusUser)} onOpenChange={(open) => !open && setStatusUser(null)} />
        </>
      )}
    </>
  )
}

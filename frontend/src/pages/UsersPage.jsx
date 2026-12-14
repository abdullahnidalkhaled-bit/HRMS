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
import { UnitName } from '@/features/org-units/components/UnitName'
import { UnitSelect } from '@/features/org-units/components/UnitSelect'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { InactiveOrganizationNotice } from '@/features/organizations/components/InactiveOrganizationNotice'
import { OrganizationSelect } from '@/features/organizations/components/OrganizationSelect'
import { useOrganizationScope } from '@/features/organizations/useOrganizationScope'
import { ResetPasswordDialog } from '@/features/users/components/ResetPasswordDialog'
import { UserFormDialog } from '@/features/users/components/UserFormDialog'
import { UserStatusDialog } from '@/features/users/components/UserStatusDialog'
import { useUsers } from '@/features/users/hooks'
import { useDebounce } from '@/hooks/useDebounce'
import { useListParams } from '@/hooks/useListParams'
import { usePermissions } from '@/hooks/usePermissions'
import { showsQueryError } from '@/utils/errors'
import { formatDate, formatNumber } from '@/utils/format'
import { ROLES, canManageAccount, canSetEmployeeStatus } from '@/utils/permissions'

const FILTERS = ['q', 'role', 'status', 'unit', 'org']

/**
 * The people of the user's own scope (ADMIN: their Organization; MANAGER: themselves and their subtree). For the platform identity (SUPER_ADMIN) the same route is the list
 * of ADMINISTRATORS: the backend lists nothing else to it, and an administrator has no unit and no role to filter by, so the role and unit filters and the unit column
 * are not offered, while the Organization is: that is how administrators are told apart.
 */
export default function UsersPage() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { user: me } = useAuth()
  const { can, role: myRole, isSuperAdmin } = usePermissions()
  const canCreate = can('users:create')

  const { page, limit, filters, set, clear, hasFilters } = useListParams(FILTERS)
  // A SUPER_ADMIN belongs to no Organization: they may narrow the list to one. Everybody else gets their own, decided by the backend.
  const scope = useOrganizationScope(filters.org)
  const units = useUnitDirectory() // no request for the platform identity: it has no tree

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
    role: isSuperAdmin ? undefined : filters.role,
    isActive: filters.status === 'active' ? true : filters.status === 'inactive' ? false : undefined,
    orgUnitId: isSuperAdmin ? undefined : filters.unit,
    organizationId: scope.organizationId || undefined,
  })

  const [formState, setFormState] = useState({ open: false, user: null })
  const [resetUser, setResetUser] = useState(null)
  const [statusUser, setStatusUser] = useState(null)

  const rows = query.data?.data
  const total = query.data?.meta.total
  // the roles the list can contain: a SUPER_ADMIN account is never in it (the platform identity's list is administrators only)
  const filterRoles = ROLES.filter((role) => role !== 'SUPER_ADMIN')
  const title = isSuperAdmin ? t('users.administratorsTitle') : t('users.title')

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
    !isSuperAdmin && { id: 'role', header: t('common.role'), cell: (u) => <RoleBadge role={u.role} /> },
    isSuperAdmin && {
      id: 'organization',
      header: t('users.organization'),
      cell: (u) =>
        u.organizationId ? (
          (scope.directory.byId.get(u.organizationId)?.name ?? <span className="text-muted-foreground">{scope.directory.isLoading ? '…' : t('users.organizationUnavailable')}</span>)
        ) : (
          <span className="text-muted-foreground">{t('users.noOrganization')}</span>
        ),
    },
    !isSuperAdmin && {
      id: 'unit',
      header: t('users.orgUnit'),
      cell: (u) => <UnitName unitId={u.orgUnitId} role={u.role} unitsById={units.byId} loading={units.isLoading} />,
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
      cell: (u) => {
        // The backend decides; these are the actions it would not refuse. An ADMIN cannot touch other administrators (403).
        const manageable = can('users:manage') && canManageAccount(myRole, u.role)
        // a MANAGER may only activate / deactivate an EMPLOYEE (the backend decides whether it is one of theirs): no edit, no password reset, no creation
        const statusOnly = !manageable && canSetEmployeeStatus(me, u)
        return (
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
              {manageable && (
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
              {statusOnly && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant={u.isActive ? 'destructive' : 'default'} onSelect={() => setStatusUser(u)}>
                    {u.isActive ? <UserX className="size-4" aria-hidden="true" /> : <UserCheck className="size-4" aria-hidden="true" />}
                    {u.isActive ? t('users.deactivate') : t('users.activate')}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )
      },
    },
  ].filter(Boolean)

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
      title={isSuperAdmin ? t('users.administratorsEmptyTitle') : t('users.emptyTitle')}
      description={isSuperAdmin ? t('users.administratorsEmptyText') : t('users.emptyText')}
      action={
        canCreate && (
          <Button size="sm" onClick={() => setFormState({ open: true, user: null })}>
            <Plus className="size-4" aria-hidden="true" />
            {isSuperAdmin ? t('users.addAdministrator') : t('users.add')}
          </Button>
        )
      }
    />
  )

  const subtitle = isSuperAdmin ? 'users.subtitleSuperAdmin' : can('users:manage') ? 'users.subtitleAdmin' : 'users.subtitleManager'

  return (
    <>
      <PageHeader
        title={title}
        description={total !== undefined ? `${t(subtitle)} · ${t('users.count', { count: formatNumber(total, lang) })}` : t(subtitle)}
        actions={
          canCreate && (
            <Button onClick={() => setFormState({ open: true, user: null })}>
              <Plus className="size-4" aria-hidden="true" />
              {isSuperAdmin ? t('users.addAdministrator') : t('users.add')}
            </Button>
          )
        }
      />

      <InactiveOrganizationNotice organization={scope.organization} />

      {/* filters */}
      <div
        className={`grid gap-3 rounded-xl border bg-card p-4 shadow-card sm:grid-cols-2 ${
          isSuperAdmin ? 'lg:grid-cols-[minmax(0,2fr)_repeat(2,minmax(0,1fr))_auto]' : 'lg:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))_auto]'
        }`}
      >
        <SearchInput value={search} onChange={setSearch} placeholder={t('users.searchPlaceholder')} className="sm:col-span-2 lg:col-span-1" />
        {isSuperAdmin && (
          <OrganizationSelect
            organizations={scope.directory.items}
            value={scope.organizationId}
            onChange={(org) => set({ org, unit: '' })}
            emptyLabel={t('users.allOrganizations')}
            aria-label={t('users.organization')}
          />
        )}
        {!isSuperAdmin && (
          <SimpleSelect
            value={filters.role}
            onChange={(role) => set({ role })}
            options={filterRoles.map((role) => ({ value: role, label: t(`roles.${role}`) }))}
            emptyLabel={t('users.allRoles')}
            aria-label={t('common.role')}
          />
        )}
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
        {!isSuperAdmin && (
          <UnitSelect units={units.flat} value={filters.unit} onChange={(unit) => set({ unit })} emptyLabel={t('users.allUnits')} aria-label={t('users.orgUnit')} />
        )}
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
          <DataTable columns={columns} rows={rows} getRowKey={(u) => u.id} loading={query.isLoading} empty={empty} caption={title} />
        </div>
      )}

      <Pagination meta={query.data?.meta} loading={query.isFetching} onPageChange={(p) => set({ page: p })} onLimitChange={(l) => set({ limit: l })} />

      {can('users:manage') && (
        <>
          <UserFormDialog key={formState.user?.id ?? 'new'} open={formState.open} user={formState.user} defaultOrganizationId={scope.organizationId} onOpenChange={(open) => setFormState((s) => ({ ...s, open }))} />
          <ResetPasswordDialog user={resetUser} open={Boolean(resetUser)} onOpenChange={(open) => !open && setResetUser(null)} />
        </>
      )}
      {(can('users:manage') || can('employees:setStatus')) && <UserStatusDialog user={statusUser} open={Boolean(statusUser)} onOpenChange={(open) => !open && setStatusUser(null)} />}
    </>
  )
}

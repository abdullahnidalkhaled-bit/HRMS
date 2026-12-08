import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ChevronsDownUp, ChevronsUpDown, FolderPlus, Network, Pencil, Plus, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { RoleBadge } from '@/components/common/Badges'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { SearchInput } from '@/components/common/SearchInput'
import { EmptyState, ErrorState } from '@/components/common/States'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useLocale } from '@/contexts/LocaleContext'
import { OrgTree } from '@/features/org-units/components/OrgTree'
import { OrgUnitFormDialog } from '@/features/org-units/components/OrgUnitFormDialog'
import { useDeleteOrgUnit, useOrgUnit, useUnitDirectory } from '@/features/org-units/hooks'
import { useUsers } from '@/features/users/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { getErrorMessage } from '@/utils/errors'
import { formatDateTime, formatNumber } from '@/utils/format'
import { findNode } from '@/utils/tree'

const AUTO_EXPAND_LIMIT = 40 // small trees open fully, large ones open at the top level only

function Stat({ label, value }) {
  return (
    <div className="rounded-lg bg-muted/60 p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-xl font-semibold">{value}</dd>
    </div>
  )
}

function UnitMembers({ unitId }) {
  const { t } = useTranslation()
  const [page, setPage] = useState(1) // UnitDetails is keyed by unit, so this starts at page 1 for every unit
  const members = useUsers({ orgUnitId: unitId, page, limit: 8 })

  return (
    <section aria-labelledby="members-title" className="space-y-3">
      <h3 id="members-title" className="text-sm font-semibold">
        {t('organization.members')}
      </h3>
      {members.isLoading ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-11 w-full" />
          ))}
        </div>
      ) : members.isError ? (
        <ErrorState error={members.error} onRetry={members.refetch} retrying={members.isFetching} compact />
      ) : members.data.data.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">{t('organization.noMembers')}</p>
      ) : (
        <>
          <ul className="divide-y rounded-lg border">
            {members.data.data.map((member) => (
              <li key={member.id} className="flex items-center gap-3 p-3">
                <UserAvatar name={member.name} seed={member.id} />
                <div className="min-w-0 flex-1">
                  <Link to={`/users/${member.id}`} className="block truncate text-sm font-medium hover:underline">
                    {member.name}
                  </Link>
                  <p className="ltr-isolate max-w-full truncate text-xs text-muted-foreground">{member.email}</p>
                </div>
                <RoleBadge role={member.role} />
              </li>
            ))}
          </ul>
          <Pagination meta={members.data.meta} loading={members.isFetching} onPageChange={setPage} hideWhenSingle />
        </>
      )}
    </section>
  )
}

function UnitDetails({ unitId, node, canManage, canMembers, onSelect, onEdit, onAddChild, onDelete }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const unit = useOrgUnit(unitId)
  const n = (v) => formatNumber(v, lang)

  if (unit.isLoading) return <Skeleton className="h-64 w-full rounded-xl" />
  if (unit.isError) return <ErrorState error={unit.error} onRetry={unit.refetch} retrying={unit.isFetching} />

  const { data } = unit
  const children = node?.children ?? []
  const occupied = data._count.children > 0 || data._count.users > 0

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-xl font-semibold">{data.name}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {data.parent ? (
              <>
                {t('organization.partOf')}{' '}
                <button type="button" onClick={() => onSelect(data.parent.id)} className="font-medium text-brand hover:underline">
                  {data.parent.name}
                </button>
              </>
            ) : (
              t('organization.topLevelUnit')
            )}
          </p>
        </div>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => onAddChild(data)}>
              <FolderPlus className="size-4" aria-hidden="true" />
              {t('organization.addChild')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => onEdit(data)}>
              <Pencil className="size-4" aria-hidden="true" />
              {t('common.edit')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="text-destructive hover:text-destructive"
              onClick={() => onDelete(data)}
              disabled={occupied}
              title={occupied ? t('organization.deleteBlocked') : undefined}
            >
              <Trash2 className="size-4" aria-hidden="true" />
              {t('common.delete')}
            </Button>
          </div>
        )}
      </div>

      {canManage && occupied && <p className="-mt-3 text-xs text-muted-foreground">{t('organization.deleteBlocked')}</p>}

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Stat label={t('organization.subUnits')} value={n(data._count.children)} />
        <Stat label={t('organization.directMembers')} value={n(data._count.users)} />
        <div className="col-span-2 rounded-lg bg-muted/60 p-3 sm:col-span-1">
          <dt className="text-xs text-muted-foreground">{t('common.updated')}</dt>
          <dd className="mt-1 text-sm font-medium">{formatDateTime(data.updatedAt, lang)}</dd>
        </div>
      </dl>

      {children.length > 0 && (
        <section aria-labelledby="children-title" className="space-y-2">
          <h3 id="children-title" className="text-sm font-semibold">
            {t('organization.subUnits')}
          </h3>
          <ul className="flex flex-wrap gap-2">
            {children.map((child) => (
              <li key={child.id}>
                <button
                  type="button"
                  onClick={() => onSelect(child.id)}
                  className="rounded-full border bg-background px-3 py-1 text-sm transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {child.name}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {canMembers ? <UnitMembers unitId={unitId} /> : <p className="text-sm text-muted-foreground">{t('organization.membersHidden')}</p>}
    </div>
  )
}

export default function OrganizationPage() {
  const { t } = useTranslation()
  const { can } = usePermissions()
  const canManage = can('orgUnits:manage')
  const canMembers = can('orgUnits:members')
  const directory = useUnitDirectory()
  const remove = useDeleteOrgUnit()

  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const [expandedOverride, setExpandedOverride] = useState(null) // null = the default expansion below
  const [form, setForm] = useState({ open: false, unit: null, parentId: '' })
  const [deleting, setDeleting] = useState(null)

  const { tree, flat } = directory
  const selectedId = flat.some((u) => u.id === params.get('unit')) ? params.get('unit') : (tree[0]?.id ?? null)
  const selectedNode = useMemo(() => (selectedId ? findNode(tree, selectedId) : null), [tree, selectedId])

  // Small trees open fully, large ones at the top level; the user's own toggles replace the default.
  const defaultExpanded = useMemo(
    () => new Set(flat.length <= AUTO_EXPAND_LIMIT ? flat.filter((u) => u.childCount > 0).map((u) => u.id) : tree.map((r) => r.id)),
    [flat, tree],
  )
  const expanded = expandedOverride ?? defaultExpanded
  const updateExpanded = (change) => setExpandedOverride((previous) => change(new Set(previous ?? defaultExpanded)))

  const select = (id) => {
    setParams((previous) => {
      const next = new URLSearchParams(previous)
      next.set('unit', id)
      return next
    }, { replace: true })
    // make sure the ancestors of the selected unit are open
    const unit = flat.find((u) => u.id === id)
    if (unit?.parentId) updateExpanded((open) => open.add(unit.parentId))
  }

  const toggle = (id) =>
    updateExpanded((open) => {
      if (open.has(id)) open.delete(id)
      else open.add(id)
      return open
    })

  const expandAll = () => setExpandedOverride(new Set(flat.filter((u) => u.childCount > 0).map((u) => u.id)))
  const collapseAll = () => setExpandedOverride(new Set())

  const confirmDelete = () =>
    remove.mutate(deleting.id, {
      onSuccess: () => {
        toast.success(t('organization.deletedToast', { name: deleting.name }))
        if (deleting.parentId) select(deleting.parentId)
        else setParams({}, { replace: true })
        setDeleting(null)
      },
      onError: (error) => {
        toast.error(getErrorMessage(error)) // 409 UNIT_NOT_EMPTY (someone added a member meanwhile)
        setDeleting(null)
      },
    })

  return (
    <>
      <PageHeader
        title={t('organization.title')}
        description={canManage ? t('organization.subtitleAdmin') : t('organization.subtitleScoped')}
        actions={
          canManage && (
            <Button onClick={() => setForm({ open: true, unit: null, parentId: '' })}>
              <Plus className="size-4" aria-hidden="true" />
              {t('organization.newUnit')}
            </Button>
          )
        }
      />

      {directory.isLoading ? (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <Skeleton className="h-96 rounded-xl" />
          <Skeleton className="h-96 rounded-xl" />
        </div>
      ) : directory.isError ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={directory.error} onRetry={directory.refetch} retrying={directory.isFetching} />
        </div>
      ) : tree.length === 0 ? (
        <div className="rounded-xl border bg-card shadow-card">
          <EmptyState
            title={canManage ? t('organization.emptyTitle') : t('organization.emptyScopedTitle')}
            description={canManage ? t('organization.emptyText') : t('organization.emptyScopedText')}
            action={
              canManage && (
                <Button size="sm" onClick={() => setForm({ open: true, unit: null, parentId: '' })}>
                  <Plus className="size-4" aria-hidden="true" />
                  {t('organization.newUnit')}
                </Button>
              )
            }
          />
        </div>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <section className="rounded-xl border bg-card p-4 shadow-card" aria-label={t('organization.structure')}>
            <div className="mb-3 flex items-center gap-2">
              <SearchInput value={search} onChange={setSearch} placeholder={t('organization.searchPlaceholder')} className="flex-1" />
              <Button variant="outline" size="icon" onClick={expandAll} aria-label={t('organization.expandAll')} title={t('organization.expandAll')}>
                <ChevronsUpDown className="size-4" aria-hidden="true" />
              </Button>
              <Button variant="outline" size="icon" onClick={collapseAll} aria-label={t('organization.collapseAll')} title={t('organization.collapseAll')}>
                <ChevronsDownUp className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <div className="scrollbar-thin max-h-[60svh] overflow-y-auto pe-1">
              <OrgTree tree={tree} selectedId={selectedId} expanded={expanded} onToggle={toggle} onSelect={select} search={search} />
            </div>
          </section>

          <section className="rounded-xl border bg-card p-5 shadow-card" aria-label={t('organization.details')}>
            {selectedId ? (
              <UnitDetails
                key={selectedId}
                unitId={selectedId}
                node={selectedNode}
                canManage={canManage}
                canMembers={canMembers}
                onSelect={select}
                onEdit={(unit) => setForm({ open: true, unit, parentId: '' })}
                onAddChild={(unit) => setForm({ open: true, unit: null, parentId: unit.id })}
                onDelete={setDeleting}
              />
            ) : (
              <EmptyState compact title={t('organization.selectUnit')} description={t('organization.selectUnitText')} />
            )}
          </section>
        </div>
      )}

      {canManage && (
        <>
          <OrgUnitFormDialog
            open={form.open}
            onOpenChange={(open) => setForm((s) => ({ ...s, open }))}
            unit={form.unit}
            defaultParentId={form.parentId}
            tree={tree}
            flat={flat}
            onSaved={(saved) => {
              if (!saved) return
              if (saved.parentId) updateExpanded((open) => open.add(saved.parentId)) // show the new unit
              select(saved.id)
            }}
          />
          <ConfirmDialog
            open={Boolean(deleting)}
            onOpenChange={(open) => !open && setDeleting(null)}
            destructive
            loading={remove.isPending}
            title={t('organization.deleteTitle', { name: deleting?.name })}
            description={t('organization.deleteText')}
            confirmLabel={t('common.delete')}
            onConfirm={confirmDelete}
          />
        </>
      )}
    </>
  )
}

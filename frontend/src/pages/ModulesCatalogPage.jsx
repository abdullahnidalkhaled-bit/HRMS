import { useState } from 'react'
import { Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActiveBadge } from '@/components/common/Badges'
import { DataTable } from '@/components/common/DataTable'
import { PageHeader } from '@/components/common/PageHeader'
import { EmptyState, ErrorState } from '@/components/common/States'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { CatalogModuleDialog } from '@/features/subscriptions/components/CatalogModuleDialog'
import { useModuleCatalog } from '@/features/subscriptions/hooks'
import { showsQueryError } from '@/utils/errors'

/**
 * The module catalog (GET /api/modules, PATCH /api/modules/:code): SUPER_ADMIN only (route guarded in App.jsx; the backend refuses anybody else). Modules are managed by
 * releases, so there is no create and no delete here: a module can be renamed, described, and offered or withdrawn.
 */
export default function ModulesCatalogPage() {
  const { t } = useTranslation()
  const query = useModuleCatalog()
  const [editing, setEditing] = useState(null)

  const columns = [
    { id: 'code', header: t('subscriptions.catalog.code'), mobile: 'title', cell: (m) => <span className="ltr-isolate font-mono text-xs font-medium">{m.code}</span> },
    { id: 'name', header: t('subscriptions.catalog.name'), cell: (m) => <span className="font-medium">{m.name}</span> },
    {
      id: 'description',
      header: t('subscriptions.catalog.description'),
      cell: (m) => <span className="text-muted-foreground">{m.description ?? t('subscriptions.catalog.noDescription')}</span>,
    },
    { id: 'status', header: t('common.status'), cell: (m) => <ActiveBadge active={m.isActive} /> },
    {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      mobile: 'actions',
      headerClassName: 'w-12',
      cell: (m) => (
        <Button variant="ghost" size="icon" aria-label={t('subscriptions.catalog.editTitle', { name: m.name })} onClick={() => setEditing(m)}>
          <Pencil className="size-4" aria-hidden="true" />
        </Button>
      ),
    },
  ]

  return (
    <>
      <PageHeader title={t('subscriptions.catalog.title')} description={t('subscriptions.catalog.subtitle')} />

      <Alert variant="warning">{t('subscriptions.catalog.inactiveNote')}</Alert>

      {showsQueryError(query) ? (
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      ) : (
        <DataTable
          columns={columns}
          rows={query.data?.data}
          getRowKey={(m) => m.code}
          loading={query.isLoading}
          caption={t('subscriptions.catalog.title')}
          empty={<EmptyState title={t('subscriptions.catalog.emptyTitle')} description={t('subscriptions.catalog.emptyText')} />}
        />
      )}

      <CatalogModuleDialog module={editing} open={Boolean(editing)} onOpenChange={(open) => !open && setEditing(null)} />
    </>
  )
}

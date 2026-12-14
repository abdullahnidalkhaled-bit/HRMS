import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Pencil, Plus, Power } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActiveBadge, SetupBadge } from '@/components/common/Badges'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { EmptyState, ErrorState } from '@/components/common/States'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useLocale } from '@/contexts/LocaleContext'
import { InactiveOrganizationNotice } from '@/features/organizations/components/InactiveOrganizationNotice'
import { OrganizationFormDialog } from '@/features/organizations/components/OrganizationFormDialog'
import { OrganizationStatusDialog } from '@/features/organizations/components/OrganizationStatusDialog'
import { SetupPendingNotice } from '@/features/organizations/components/SetupPendingNotice'
import { useOrganization } from '@/features/organizations/hooks'
import { OrganizationSubscriptionSection } from '@/features/subscriptions/components/OrganizationSubscriptionSection'
import { UserFormDialog } from '@/features/users/components/UserFormDialog'
import { useUsers } from '@/features/users/hooks'
import { showsQueryError } from '@/utils/errors'
import { formatDateTime } from '@/utils/format'

function Detail({ label, children }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-sm font-medium text-foreground">{children}</dd>
    </div>
  )
}

/**
 * One Organization (GET /api/organizations/:id): its record, its setup state and its administrators. SUPER_ADMIN only. Its units, people and attendance are the business
 * of its own administrators: the platform identity cannot open them, so nothing here leads to them.
 */
export default function OrganizationDetailsPage() {
  const { id } = useParams()
  const { t } = useTranslation()
  const { lang } = useLocale()
  const query = useOrganization(id)
  const [adminPage, setAdminPage] = useState(1)
  const admins = useUsers({ organizationId: id, role: 'ADMIN', page: adminPage, limit: 10 }, { enabled: query.isSuccess })
  const [renaming, setRenaming] = useState(false)
  const [changingStatus, setChangingStatus] = useState(false)
  const [addingAdmin, setAddingAdmin] = useState(false)

  const back = (
    <Link to="/organizations" className="mb-3 inline-flex items-center gap-1.5 rounded text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
      <ArrowLeft className="rtl-flip size-4" aria-hidden="true" />
      {t('organizations.backToList')}
    </Link>
  )

  if (query.isLoading) {
    return (
      <>
        <PageHeader title={<span className="block h-8 w-56 animate-pulse rounded-md bg-accent" aria-label={t('common.loading')} />}>{back}</PageHeader>
        <Skeleton className="h-48 w-full rounded-xl" />
      </>
    )
  }

  if (showsQueryError(query)) {
    return (
      <>
        <PageHeader title={t('organizations.detailsTitle')}>{back}</PageHeader>
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      </>
    )
  }

  const organization = query.data

  return (
    <>
      <PageHeader
        title={organization.name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <ActiveBadge active={organization.isActive} />
            <SetupBadge complete={organization.setupComplete} />
          </span>
        }
        actions={
          <>
            <Button variant="outline" onClick={() => setRenaming(true)}>
              <Pencil className="size-4" aria-hidden="true" />
              {t('organizations.rename')}
            </Button>
            <Button variant={organization.isActive ? 'outline' : 'default'} className={organization.isActive ? 'text-destructive hover:text-destructive' : undefined} onClick={() => setChangingStatus(true)}>
              <Power className="size-4" aria-hidden="true" />
              {organization.isActive ? t('organizations.deactivate') : t('organizations.activate')}
            </Button>
          </>
        }
      >
        {back}
      </PageHeader>

      <InactiveOrganizationNotice organization={organization} />
      <SetupPendingNotice organization={organization} />

      <section className="rounded-xl border bg-card p-5 shadow-card" aria-labelledby="organization-title">
        <h2 id="organization-title" className="mb-4 text-base font-semibold">
          {t('organizations.details')}
        </h2>
        <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
          <Detail label={t('organizations.name')}>{organization.name}</Detail>
          <Detail label={t('common.status')}>
            <ActiveBadge active={organization.isActive} />
          </Detail>
          <Detail label={t('organizations.setupState')}>
            <SetupBadge complete={organization.setupComplete} />
          </Detail>
          <Detail label={t('organizations.setupCompletedOn')}>
            {organization.setupCompletedAt ? formatDateTime(organization.setupCompletedAt, lang) : t('organizations.setupNotYet')}
          </Detail>
          <Detail label={t('common.created')}>{formatDateTime(organization.createdAt, lang)}</Detail>
          <Detail label={t('common.updated')}>{formatDateTime(organization.updatedAt, lang)}</Detail>
        </dl>
      </section>

      <section className="space-y-3" aria-labelledby="admins-title">
        <div className="flex items-center justify-between gap-3">
          <h2 id="admins-title" className="text-base font-semibold">
            {t('organizations.administrators')}
          </h2>
          <Button variant="outline" size="sm" onClick={() => setAddingAdmin(true)}>
            <Plus className="size-4" aria-hidden="true" />
            {t('organizations.addAdministrator')}
          </Button>
        </div>
        {admins.isLoading ? (
          <Skeleton className="h-24 w-full rounded-xl" />
        ) : showsQueryError(admins) ? (
          <div className="rounded-xl border bg-card shadow-card">
            <ErrorState error={admins.error} onRetry={admins.refetch} retrying={admins.isFetching} compact />
          </div>
        ) : admins.data.data.length === 0 ? (
          <div className="rounded-xl border bg-card shadow-card">
            <EmptyState compact title={t('organizations.noAdministrators')} description={t('organizations.noAdministratorsText')} />
          </div>
        ) : (
          <>
            <ul className="divide-y rounded-xl border bg-card shadow-card">
              {admins.data.data.map((admin) => (
                <li key={admin.id} className="flex items-center gap-3 p-4">
                  <UserAvatar name={admin.name} seed={admin.id} />
                  <div className="min-w-0 flex-1">
                    <Link to={`/users/${admin.id}`} className="block truncate text-sm font-medium hover:underline">
                      {admin.name}
                    </Link>
                    <p className="ltr-isolate max-w-full truncate text-xs text-muted-foreground">{admin.email}</p>
                  </div>
                  <ActiveBadge active={admin.isActive} />
                </li>
              ))}
            </ul>
            <Pagination meta={admins.data.meta} loading={admins.isFetching} onPageChange={setAdminPage} hideWhenSingle />
          </>
        )}
      </section>

      <OrganizationSubscriptionSection organization={organization} />

      <OrganizationFormDialog open={renaming} organization={organization} onOpenChange={setRenaming} />
      <OrganizationStatusDialog organization={organization} open={changingStatus} onOpenChange={setChangingStatus} />
      <UserFormDialog open={addingAdmin} user={null} defaultOrganizationId={organization.id} defaultRole="ADMIN" onOpenChange={setAddingAdmin} />
    </>
  )
}

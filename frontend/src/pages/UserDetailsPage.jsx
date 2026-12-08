import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, KeyRound, Pencil, UserCheck, UserX } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActiveBadge, Pill, RoleBadge } from '@/components/common/Badges'
import { PageHeader } from '@/components/common/PageHeader'
import { Pagination } from '@/components/common/Pagination'
import { EmptyState, ErrorState } from '@/components/common/States'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useAuth } from '@/contexts/AuthContext'
import { useLocale } from '@/contexts/LocaleContext'
import { CorrectAttendanceDialog } from '@/features/attendance/components/CorrectAttendanceDialog'
import { SessionsTable } from '@/features/attendance/components/SessionsTable'
import { useTeamAttendance } from '@/features/attendance/hooks'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { ResetPasswordDialog } from '@/features/users/components/ResetPasswordDialog'
import { UserFormDialog } from '@/features/users/components/UserFormDialog'
import { UserStatusDialog } from '@/features/users/components/UserStatusDialog'
import { useUser } from '@/features/users/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { formatDateTime } from '@/utils/format'
import { unitPath } from '@/utils/tree'

function Detail({ label, children }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-sm font-medium text-foreground">{children}</dd>
    </div>
  )
}

export default function UserDetailsPage() {
  const { id } = useParams()
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { user: me } = useAuth()
  const { can } = usePermissions()
  const units = useUnitDirectory()
  const query = useUser(id)

  const [editing, setEditing] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [changingStatus, setChangingStatus] = useState(false)
  const [correcting, setCorrecting] = useState(null)
  const [attendancePage, setAttendancePage] = useState(1)

  const canManage = can('users:manage')
  const canSeeAttendance = can('attendance:team')
  const isSelf = id === me.id
  const attendance = useTeamAttendance({ userId: id, page: attendancePage, limit: 10 }, { enabled: canSeeAttendance && query.isSuccess })

  const back = (
    <Link to={can('users:list') ? '/users' : '/'} className="mb-3 inline-flex items-center gap-1.5 rounded text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
      <ArrowLeft className="rtl-flip size-4" aria-hidden="true" />
      {can('users:list') ? t('users.backToList') : t('common.backToDashboard')}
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

  if (query.isError) {
    return (
      <>
        <PageHeader title={t('users.detailsTitle')}>{back}</PageHeader>
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      </>
    )
  }

  const user = query.data
  const unit = units.byId.get(user.orgUnitId)

  return (
    <>
      <PageHeader
        leading={<UserAvatar name={user.name} seed={user.id} className="size-14 text-lg" />}
        title={user.name}
        description={<span className="ltr-isolate">{user.email}</span>}
        actions={
          canManage && (
            <>
              <Button variant="outline" onClick={() => setEditing(true)}>
                <Pencil className="size-4" aria-hidden="true" />
                {t('common.edit')}
              </Button>
              {!isSelf && (
                <Button variant="outline" onClick={() => setResetting(true)}>
                  <KeyRound className="size-4" aria-hidden="true" />
                  {t('users.resetPassword')}
                </Button>
              )}
              {!isSelf && (
                <Button variant={user.isActive ? 'outline' : 'default'} className={user.isActive ? 'text-destructive hover:text-destructive' : undefined} onClick={() => setChangingStatus(true)}>
                  {user.isActive ? <UserX className="size-4" aria-hidden="true" /> : <UserCheck className="size-4" aria-hidden="true" />}
                  {user.isActive ? t('users.deactivate') : t('users.activate')}
                </Button>
              )}
            </>
          )
        }
      >
        {back}
      </PageHeader>

      <section className="rounded-xl border bg-card p-5 shadow-card" aria-labelledby="account-title">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <h2 id="account-title" className="me-2 text-base font-semibold">
            {t('users.accountDetails')}
          </h2>
          <RoleBadge role={user.role} />
          <ActiveBadge active={user.isActive} />
          {user.mustChangePassword && <Pill tone="warning">{t('users.passwordChangePending')}</Pill>}
          {isSelf && <Pill tone="teal">{t('common.you')}</Pill>}
        </div>
        <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
          <Detail label={t('users.fullName')}>{user.name}</Detail>
          <Detail label={t('auth.email')}>
            <span className="ltr-isolate">{user.email}</span>
          </Detail>
          <Detail label={t('common.role')}>{t(`roles.${user.role}`)}</Detail>
          <Detail label={t('users.orgUnit')}>
            {unit ? <Link to="/organization" className="hover:underline">{unitPath(unit)}</Link> : user.orgUnitId ? '…' : t('common.noUnit')}
          </Detail>
          <Detail label={t('common.created')}>{formatDateTime(user.createdAt, lang)}</Detail>
          <Detail label={t('common.updated')}>{formatDateTime(user.updatedAt, lang)}</Detail>
        </dl>
        {isSelf && (
          <p className="mt-5 text-sm text-muted-foreground">
            <Link to="/profile" className="font-medium text-brand hover:underline">
              {t('users.manageOwnAccount')}
            </Link>
          </p>
        )}
      </section>

      {canSeeAttendance && (
        <section className="space-y-3" aria-labelledby="history-title">
          <h2 id="history-title" className="text-base font-semibold">
            {t('users.attendanceHistory')}
          </h2>
          {attendance.isError && !attendance.data ? (
            <div className="rounded-xl border bg-card shadow-card">
              <ErrorState error={attendance.error} onRetry={attendance.refetch} retrying={attendance.isFetching} compact />
            </div>
          ) : (
            <>
              <SessionsTable
                sessions={attendance.data?.data}
                loading={attendance.isLoading}
                skeletonRows={4}
                unitsById={units.byId}
                canLinkUser={false}
                onCorrect={can('attendance:correct') ? setCorrecting : undefined}
                empty={<EmptyState compact title={t('attendance.emptyTitle')} description={t('users.noAttendance')} />}
              />
              <Pagination meta={attendance.data?.meta} loading={attendance.isFetching} onPageChange={setAttendancePage} hideWhenSingle />
            </>
          )}
        </section>
      )}

      {canManage && (
        <>
          <UserFormDialog key={user.id} open={editing} user={user} onOpenChange={setEditing} />
          <ResetPasswordDialog user={user} open={resetting} onOpenChange={setResetting} />
          <UserStatusDialog user={user} open={changingStatus} onOpenChange={setChangingStatus} />
        </>
      )}
      <CorrectAttendanceDialog
        session={correcting ? { ...correcting, user: { id: user.id, name: user.name, orgUnitId: user.orgUnitId } } : null}
        open={Boolean(correcting)}
        onOpenChange={(open) => !open && setCorrecting(null)}
      />
    </>
  )
}

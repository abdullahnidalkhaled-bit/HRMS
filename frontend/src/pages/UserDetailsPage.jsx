import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRightLeft, KeyRound, Pencil, UserCheck, UserCog, UserX } from 'lucide-react'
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
import { UnitName } from '@/features/org-units/components/UnitName'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { InactiveOrganizationNotice } from '@/features/organizations/components/InactiveOrganizationNotice'
import { useOrganization } from '@/features/organizations/hooks'
import { UnitChangeDialog } from '@/features/transfers/components/UnitChangeDialog'
import { AssignmentHistory, TransferHistory } from '@/features/transfers/components/UnitHistory'
import { ResetPasswordDialog } from '@/features/users/components/ResetPasswordDialog'
import { UserFormDialog } from '@/features/users/components/UserFormDialog'
import { UserStatusDialog } from '@/features/users/components/UserStatusDialog'
import { useUser } from '@/features/users/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { showsQueryError } from '@/utils/errors'
import { formatDateTime } from '@/utils/format'
import { ATTENDANCE_MODULE } from '@/utils/modules'
import { canManageAccount, canSetEmployeeStatus, canViewAttendanceOf, isLimitedUserRecord } from '@/utils/permissions'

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
  const { can, role: myRole, isSuperAdmin, hasModule } = usePermissions()
  const query = useUser(id)
  const user = query.data

  // The unit names come from the caller's own tree (an ADMIN's, a MANAGER's subtree); the platform identity has none and no request is made.
  const units = useUnitDirectory({ enabled: query.isSuccess })
  const organization = useOrganization(user?.organizationId, { enabled: isSuperAdmin && Boolean(user?.organizationId) })

  const [editing, setEditing] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [changingStatus, setChangingStatus] = useState(false)
  const [changingUnit, setChangingUnit] = useState(false)
  const [correcting, setCorrecting] = useState(null)
  const [attendancePage, setAttendancePage] = useState(1)
  const [historyPage, setHistoryPage] = useState(1)

  const isSelf = id === me.id
  // Attendance history is the ATTENDANCE module's: while the organization does not have it, the section is not shown and nothing is requested (the rest of the page is core).
  // A manager is not shown the attendance of ANOTHER manager (the record they see is the limited one): nothing is requested for it either.
  const hasAttendance = Boolean(user) && canViewAttendanceOf(me, user) && hasModule(ATTENDANCE_MODULE)
  const attendance = useTeamAttendance(
    { userId: id, page: attendancePage, limit: 10 },
    { enabled: query.isSuccess && hasAttendance },
  )

  const back = (
    <Link to={can('users:list') ? '/users' : '/'} className="mb-3 inline-flex items-center gap-1.5 rounded text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
      <ArrowLeft className="rtl-flip size-4" aria-hidden="true" />
      {can('users:list') ? t(isSuperAdmin ? 'users.backToAdministrators' : 'users.backToList') : t('common.backToDashboard')}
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
        <PageHeader title={t('users.detailsTitle')}>{back}</PageHeader>
        <div className="rounded-xl border bg-card shadow-card">
          <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} />
        </div>
      </>
    )
  }

  // What the backend would not refuse. An ADMIN cannot touch another administrator; nobody changes their OWN role / status / unit.
  const canManage = can('users:manage') && canManageAccount(myRole, user.role)
  const canTransfer = can('employees:transfer') && user.role === 'EMPLOYEE' && user.isActive
  const canAssign = can('managers:assign') && user.role === 'MANAGER' && user.isActive && !isSelf
  const showTransfers = user.role === 'EMPLOYEE' && (can('employees:transfer') || isSelf)
  const showAssignments = user.role === 'MANAGER' && can('managers:assign')
  const inactiveEmployee = can('employees:transfer') && user.role === 'EMPLOYEE' && !user.isActive
  // activate / deactivate: an administrator's for the accounts they manage, a MANAGER's for an EMPLOYEE (never for themselves)
  const canSetStatus = (canManage && !isSelf) || canSetEmployeeStatus(me, user)
  const limited = isLimitedUserRecord(user) // another manager seen by a manager: only id, name, e-mail, role and status

  return (
    <>
      <PageHeader
        leading={<UserAvatar name={user.name} seed={user.id} className="size-14 text-lg" />}
        title={user.name}
        description={<span className="ltr-isolate">{user.email}</span>}
        actions={
          <>
            {canTransfer && (
              <Button variant="outline" onClick={() => setChangingUnit(true)}>
                <ArrowRightLeft className="size-4" aria-hidden="true" />
                {t('transfers.action')}
              </Button>
            )}
            {canAssign && (
              <Button variant="outline" onClick={() => setChangingUnit(true)}>
                <UserCog className="size-4" aria-hidden="true" />
                {t('assignments.action')}
              </Button>
            )}
            {canManage && (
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
              </>
            )}
            {canSetStatus && (
              <Button variant={user.isActive ? 'outline' : 'default'} className={user.isActive ? 'text-destructive hover:text-destructive' : undefined} onClick={() => setChangingStatus(true)}>
                {user.isActive ? <UserX className="size-4" aria-hidden="true" /> : <UserCheck className="size-4" aria-hidden="true" />}
                {user.isActive ? t('users.deactivate') : t('users.activate')}
              </Button>
            )}
          </>
        }
      >
        {back}
      </PageHeader>

      <InactiveOrganizationNotice organization={organization.data} />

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
          {isSuperAdmin && (
            <Detail label={t('users.organization')}>
              {user.organizationId ? (organization.data?.name ?? (organization.isLoading ? '…' : t('users.organizationUnavailable'))) : t('users.noOrganization')}
            </Detail>
          )}
          {!isSuperAdmin && ( // the platform identity looks at administrators and itself: accounts that have no unit
            <Detail label={t('users.orgUnit')}>
              <UnitName unitId={user.orgUnitId} role={user.role} unitsById={units.byId} loading={units.isLoading} />
            </Detail>
          )}
          <Detail label={t('common.created')}>{formatDateTime(user.createdAt, lang)}</Detail>
          <Detail label={t('common.updated')}>{formatDateTime(user.updatedAt, lang)}</Detail>
        </dl>
        {inactiveEmployee && <p className="mt-5 text-sm text-muted-foreground">{t('transfers.inactiveEmployee')}</p>}
        {limited && <p className="mt-5 text-sm text-muted-foreground">{t('users.limitedRecordNote')}</p>}
        {isSelf && (
          <p className="mt-5 text-sm text-muted-foreground">
            <Link to="/profile" className="font-medium text-brand hover:underline">
              {t('users.manageOwnAccount')}
            </Link>
          </p>
        )}
      </section>

      {showAssignments && (
        <section className="space-y-3" aria-labelledby="assignments-title">
          <h2 id="assignments-title" className="text-base font-semibold">
            {t('assignments.historyTitle')}
          </h2>
          <AssignmentHistory managerId={id} page={historyPage} onPage={setHistoryPage} />
        </section>
      )}

      {showTransfers && (
        <section className="space-y-3" aria-labelledby="transfers-title">
          <h2 id="transfers-title" className="text-base font-semibold">
            {t('transfers.historyTitle')}
          </h2>
          <TransferHistory userId={id} page={historyPage} onPage={setHistoryPage} />
        </section>
      )}

      {hasAttendance && (
        <section className="space-y-3" aria-labelledby="history-title">
          <h2 id="history-title" className="text-base font-semibold">
            {t('users.attendanceHistory')}
          </h2>
          {showsQueryError(attendance) ? (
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
        </>
      )}
      {canSetStatus && <UserStatusDialog user={user} open={changingStatus} onOpenChange={setChangingStatus} />}
      {(canTransfer || canAssign) && <UnitChangeDialog kind={user.role === 'MANAGER' ? 'assign' : 'transfer'} person={user} open={changingUnit} onOpenChange={setChangingUnit} />}
      <CorrectAttendanceDialog
        session={correcting ? { ...correcting, user: { id: user.id, name: user.name, orgUnitId: user.orgUnitId } } : null}
        open={Boolean(correcting)}
        onOpenChange={(open) => !open && setCorrecting(null)}
      />
    </>
  )
}

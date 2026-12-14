import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { DataTable } from '@/components/common/DataTable'
import { Pagination } from '@/components/common/Pagination'
import { EmptyState, ErrorState } from '@/components/common/States'
import { useAuth } from '@/contexts/AuthContext'
import { useLocale } from '@/contexts/LocaleContext'
import { useAssignmentHistory, useTransferHistory } from '@/features/transfers/hooks'
import { useUser } from '@/features/users/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { showsQueryError } from '@/utils/errors'
import { formatDateTime } from '@/utils/format'

/**
 * Who made a change. The backend sends only an id (`actorId`, null for a row nobody recorded an actor for), so the name is looked up like any
 * other account. When it cannot be read (another Organization's administrator, a SUPER_ADMIN seen by an ADMIN, an account out of scope) it says
 * so instead of guessing.
 */
export function ActorName({ actorId }) {
  const { t } = useTranslation()
  const { user: me } = useAuth()
  const { can } = usePermissions()
  // An EMPLOYEE may read only their own record: the administrator who made their transfer is a lookup the backend always refuses, so it is not made.
  const actor = useUser(actorId, { enabled: Boolean(actorId) && actorId !== me.id && can('users:list'), retry: false })

  if (!actorId) return <span className="text-muted-foreground">{t('history.actorNotRecorded')}</span>
  if (actorId === me.id) return <>{t('common.you')}</>
  if (actor.isLoading) return <span className="text-muted-foreground">…</span>
  if (actor.isError || !actor.data) return <span className="text-muted-foreground">{t('history.actorUnavailable')}</span>
  return (
    <Link to={`/users/${actor.data.id}`} className="hover:underline">
      {actor.data.name}
    </Link>
  )
}

function UnitCell({ unit, missingKey }) {
  const { t } = useTranslation()
  // the unit as the history row names it (its current name; a deactivated unit is still named). Absent only for a first placement.
  return unit ? <span>{unit.name}</span> : <span className="text-muted-foreground">{t(missingKey)}</span>
}

/**
 * The shared table of a unit history. `rows` are normalized to { id, effectiveAt, from, to, actorId, reason }: the two histories have
 * different field names (fromUnit/toUnit, previousUnit/newUnit) and are the SAME kind of fact. Newest first, as the backend sends them.
 */
function UnitHistoryTable({ rows, loading, empty, firstKey }) {
  const { t } = useTranslation()
  const { lang } = useLocale()

  const columns = [
    {
      id: 'when',
      header: t('history.effective'),
      mobile: 'title',
      cell: (row) => <span className="whitespace-nowrap font-medium">{formatDateTime(row.effectiveAt, lang)}</span>,
    },
    {
      id: 'change',
      header: t('history.change'),
      cell: (row) => (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <UnitCell unit={row.from} missingKey={firstKey} />
          <ArrowRight className="rtl-flip size-3.5 text-muted-foreground" aria-hidden="true" />
          <UnitCell unit={row.to} missingKey="common.unitUnavailable" />
        </span>
      ),
    },
    { id: 'actor', header: t('history.by'), cell: (row) => <ActorName actorId={row.actorId} /> },
    { id: 'reason', header: t('history.reason'), cell: (row) => row.reason ?? <span className="text-muted-foreground">—</span> },
  ]

  return <DataTable columns={columns} rows={rows} getRowKey={(row) => row.id} loading={loading} skeletonRows={3} empty={empty} caption={t('history.caption')} />
}

const fromTransfer = (row) => ({ id: row.id, effectiveAt: row.effectiveAt, from: row.fromUnit, to: row.toUnit, actorId: row.actorId, reason: row.reason })
const fromAssignment = (row) => ({ id: row.id, effectiveAt: row.effectiveAt, from: row.previousUnit, to: row.newUnit, actorId: row.actorId, reason: row.reason })

function HistorySection({ query, normalize, onPage, firstKey, emptyKey }) {
  const { t } = useTranslation()
  if (showsQueryError(query)) {
    return (
      <div className="rounded-xl border bg-card shadow-card">
        <ErrorState error={query.error} onRetry={query.refetch} retrying={query.isFetching} compact />
      </div>
    )
  }
  return (
    <>
      <UnitHistoryTable
        rows={query.data?.data.map(normalize)}
        loading={query.isLoading}
        firstKey={firstKey}
        empty={<EmptyState compact title={t(`${emptyKey}.title`)} description={t(`${emptyKey}.text`)} />}
      />
      <Pagination meta={query.data?.meta} loading={query.isFetching} onPageChange={onPage} hideWhenSingle />
    </>
  )
}

/** The unit changes of an EMPLOYEE (GET /users/:id/transfers). Employees that existed before the history started have no baseline row. */
export function TransferHistory({ userId, page, onPage }) {
  const query = useTransferHistory(userId, { page, limit: 10 })
  return <HistorySection query={query} normalize={fromTransfer} onPage={onPage} firstKey="history.firstPlacement" emptyKey="transfers.empty" />
}

/** The unit assignments of a MANAGER (GET /managers/:id/assignments). */
export function AssignmentHistory({ managerId, page, onPage }) {
  const query = useAssignmentHistory(managerId, { page, limit: 10 })
  return <HistorySection query={query} normalize={fromAssignment} onPage={onPage} firstKey="history.firstAssignment" emptyKey="assignments.empty" />
}

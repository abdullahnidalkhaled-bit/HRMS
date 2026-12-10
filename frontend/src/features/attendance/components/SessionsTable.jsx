import { Link } from 'react-router-dom'
import { Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { SessionBadges } from '@/components/common/Badges'
import { DataTable } from '@/components/common/DataTable'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { useLocale } from '@/contexts/LocaleContext'
import { recordedUnit } from '@/features/attendance/utils'
import { useNow } from '@/hooks/useNow'
import { sessionZone, workDateOf } from '@/utils/dates'
import { formatDuration, formatTime, formatYmd, sessionDuration } from '@/utils/format'

/** The unit a session was RECORDED in. A missing snapshot is said to be missing: the employee's current unit is never put in its place. */
function RecordedUnit({ session, unitsById }) {
  const { t } = useTranslation()
  const unit = recordedUnit(session, unitsById)
  if (unit.kind === 'unit') return <span title={unit.path?.join(' / ')}>{unit.name}</span>
  return (
    <span className="text-muted-foreground" title={t(unit.kind === 'unrecorded' ? 'attendance.unitNotRecordedHint' : 'attendance.unitUnavailableHint')}>
      {t(unit.kind === 'unrecorded' ? 'attendance.unitNotRecorded' : 'common.unitUnavailable')}
    </span>
  )
}

/**
 * Attendance sessions as a responsive table.
 * `showEmployee` adds the employee column (team view: the API includes `user: { id, name, orgUnitId }`).
 * `onCorrect` adds the administrators' "correct check-out" action.
 *
 * Times are shown in the zone of each session (`timeZoneSnapshot`, the zone its work date was computed in), the work date as the plain
 * calendar day the backend stored, and the unit as the one recorded at check-in (`orgUnitId`, a snapshot; NULL for the history).
 */
export function SessionsTable({ sessions, loading, empty, showEmployee = false, unitsById, onCorrect, canLinkUser = true, skeletonRows }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const hasOpen = sessions?.some((s) => !s.checkOutAt)
  const now = useNow(Boolean(hasOpen), 30_000)

  const columns = [
    showEmployee && {
      id: 'employee',
      header: t('attendance.employee'),
      mobile: 'title',
      cell: (s) => {
        const identity = (
          <div className="flex min-w-0 items-center gap-3">
            <UserAvatar name={s.user?.name} seed={s.user?.id} />
            <p className="min-w-0 truncate font-medium text-foreground">{s.user?.name}</p>
          </div>
        )
        return canLinkUser && s.user ? (
          <Link to={`/users/${s.user.id}`} className="block rounded-md hover:opacity-80 focus-visible:outline-2 focus-visible:outline-ring">
            {identity}
          </Link>
        ) : (
          identity
        )
      },
    },
    {
      id: 'date',
      header: t('attendance.date'),
      mobile: showEmployee ? undefined : 'title',
      cell: (s) => <span className="whitespace-nowrap font-medium">{formatYmd(workDateOf(s), lang)}</span>,
    },
    // the unit column needs the units to name them: without them it would call every recorded unit "unavailable"
    unitsById && { id: 'unit', header: t('attendance.unitAtCheckIn'), cell: (s) => <RecordedUnit session={s} unitsById={unitsById} /> },
    { id: 'in', header: t('attendance.checkInAt'), cell: (s) => <span className="ltr-isolate tabular-nums">{formatTime(s.checkInAt, lang, sessionZone(s))}</span> },
    {
      id: 'out',
      header: t('attendance.checkOutAt'),
      cell: (s) => (s.checkOutAt ? <span className="ltr-isolate tabular-nums">{formatTime(s.checkOutAt, lang, sessionZone(s))}</span> : <span className="text-muted-foreground">—</span>),
    },
    { id: 'zone', header: t('attendance.timeZone'), cell: (s) => <span className="ltr-isolate text-xs text-muted-foreground">{s.timeZoneSnapshot ?? '—'}</span> },
    {
      id: 'duration',
      header: t('attendance.duration'),
      cell: (s) => {
        const closed = sessionDuration(s)
        if (closed !== null) return <span className="tabular-nums">{formatDuration(closed, t, lang)}</span>
        return <span className="tabular-nums text-teal">{formatDuration(now - new Date(s.checkInAt).getTime(), t, lang)}</span>
      },
    },
    { id: 'status', header: t('common.status'), cell: (s) => <SessionBadges session={s} /> },
    onCorrect && {
      id: 'actions',
      header: <span className="sr-only">{t('common.actions')}</span>,
      mobile: 'actions',
      headerClassName: 'w-12',
      cell: (s) => (
        <Button variant="ghost" size="icon" onClick={() => onCorrect(s)} aria-label={t('attendance.correct')} title={t('attendance.correct')}>
          <Pencil className="size-4" aria-hidden="true" />
        </Button>
      ),
    },
  ].filter(Boolean)

  return (
    <DataTable
      columns={columns}
      rows={sessions ?? []}
      getRowKey={(s) => s.id}
      loading={loading}
      empty={empty}
      skeletonRows={skeletonRows}
      caption={t('attendance.tableCaption')}
    />
  )
}

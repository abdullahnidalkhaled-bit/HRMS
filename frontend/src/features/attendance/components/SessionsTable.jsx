import { Link } from 'react-router-dom'
import { Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { SessionBadges } from '@/components/common/Badges'
import { DataTable } from '@/components/common/DataTable'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { useLocale } from '@/contexts/LocaleContext'
import { useNow } from '@/hooks/useNow'
import { workDateOf } from '@/utils/dates'
import { formatDuration, formatTime, formatYmd, sessionDuration } from '@/utils/format'

/**
 * Attendance sessions as a responsive table.
 * `showEmployee` adds the employee column (team view: the API includes `user: { id, name, orgUnitId }`).
 * `onCorrect` adds the ADMIN "correct check-out" action.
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
        const unit = unitsById?.get(s.user?.orgUnitId)
        const identity = (
          <div className="flex min-w-0 items-center gap-3">
            <UserAvatar name={s.user?.name} seed={s.user?.id} />
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">{s.user?.name}</p>
              {unit && <p className="truncate text-xs text-muted-foreground">{unit.name}</p>}
            </div>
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
    { id: 'in', header: t('attendance.checkInAt'), cell: (s) => <span className="ltr-isolate tabular-nums">{formatTime(s.checkInAt, lang)}</span> },
    {
      id: 'out',
      header: t('attendance.checkOutAt'),
      cell: (s) => (s.checkOutAt ? <span className="ltr-isolate tabular-nums">{formatTime(s.checkOutAt, lang)}</span> : <span className="text-muted-foreground">—</span>),
    },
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

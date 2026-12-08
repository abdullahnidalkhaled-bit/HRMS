import { useState } from 'react'
import { BarChart3, Table2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

/** Hover / keyboard-focus tooltip shared by every chart (tooltips enhance; the table view carries the same values). */
export function ChartTooltip({ active, payload, label, labelFormatter, valueFormatter, seriesName }) {
  if (!active || !payload?.length) return null
  const item = payload[0]
  return (
    <div className="rounded-lg border bg-popover px-3 py-2 text-popover-foreground shadow-pop">
      <p className="text-xs text-muted-foreground">{labelFormatter ? labelFormatter(label, item.payload) : label}</p>
      <p className="mt-0.5 flex items-center gap-2 text-sm font-semibold">
        <span className="size-2.5 rounded-full" style={{ background: 'var(--chart-1)' }} aria-hidden="true" />
        {valueFormatter(item.value)}
        {seriesName && <span className="font-normal text-muted-foreground">{seriesName}</span>}
      </p>
    </div>
  )
}

/**
 * Card around a chart, with its table-view twin (every chart has a WCAG-clean equivalent) and an optional note
 * (e.g. "partial data").
 */
export function ChartCard({ title, description, table, note, loading, className, children, actions }) {
  const { t } = useTranslation()
  const [view, setView] = useState('chart')

  return (
    <section className={cn('flex flex-col rounded-xl border bg-card p-5 shadow-card', className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {actions}
          {table && !loading && (
            <div role="group" aria-label={t('charts.view')} className="inline-flex rounded-lg border bg-muted/50 p-0.5">
              {[
                { id: 'chart', icon: BarChart3, label: t('charts.chart') },
                { id: 'table', icon: Table2, label: t('charts.table') },
              ].map(({ id, icon: Icon, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={view === id}
                  aria-label={label}
                  title={label}
                  onClick={() => setView(id)}
                  className={cn(
                    'flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                    view === id ? 'bg-card text-foreground shadow-sm' : 'hover:text-foreground',
                  )}
                >
                  <Icon className="size-4" aria-hidden="true" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="mt-4 flex-1">{view === 'table' && table ? table : children}</div>
      {note && <p className="mt-3 text-xs text-muted-foreground">{note}</p>}
    </section>
  )
}

/** Accessible two-column table used as the table view of a chart. */
export function ChartTable({ caption, headers, rows }) {
  return (
    <div className="max-h-72 overflow-auto rounded-lg border">
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="sticky top-0 bg-muted text-xs text-muted-foreground">
          <tr>
            {headers.map((header, i) => (
              <th key={header} scope="col" className={cn('px-3 py-2 font-medium', i === 0 ? 'text-start' : 'text-end')}>
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label} className="border-t">
              <th scope="row" className="px-3 py-2 text-start font-normal">
                {label}
              </th>
              <td className="px-3 py-2 text-end font-medium tabular-nums">{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

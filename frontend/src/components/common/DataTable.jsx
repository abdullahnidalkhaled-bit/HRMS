import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'

// The actions column stays at the END of the row while the table scrolls sideways (a tablet's card is narrower than a wide table), so a row's menu is always reachable.
// A pinned cell needs an opaque background of its own: the colour of the row, which on hover and in the header is the card tinted by `muted` at 50%.
const PINNED_HEAD = 'sticky end-0 border-s bg-[color-mix(in_srgb,var(--card),var(--muted)_50%)]'
const PINNED_CELL = 'sticky end-0 border-s bg-card group-hover:bg-[color-mix(in_srgb,var(--card),var(--muted)_50%)]'

/**
 * Responsive data table.
 *  - from the `md` breakpoint: a real <table>;
 *  - below it: a list of cards (a table is unreadable on a phone), built from the same column definitions.
 *
 * column = {
 *   id, header, cell(row, index),
 *   className / headerClassName   desktop cell classes,
 *   mobile: 'title' | 'actions' | 'hidden' | undefined   (title = card heading, actions = top corner, default = label/value row)
 * }
 * `empty` is rendered instead of the body when there are no rows (and nothing is loading).
 */
export function DataTable({ columns, rows = [], getRowKey, loading = false, skeletonRows = 6, empty, caption, className }) {
  const showEmpty = !loading && rows.length === 0 && empty
  const titleColumn = columns.find((c) => c.mobile === 'title') ?? columns[0]
  const actionsColumn = columns.find((c) => c.mobile === 'actions')
  const detailColumns = columns.filter((c) => c !== titleColumn && c !== actionsColumn && c.mobile !== 'hidden')

  if (showEmpty) return <div className={cn('rounded-xl border bg-card shadow-card', className)}>{empty}</div>

  return (
    <div className={cn('overflow-hidden rounded-xl border bg-card shadow-card', className)}>
      {/* ---- desktop / tablet ---- */}
      <div className="hidden md:block">
        <Table>
          {caption && <caption className="sr-only">{caption}</caption>}
          <TableHeader>
            <TableRow className="bg-muted/50 hover:bg-muted/50">
              {columns.map((column) => (
                <TableHead key={column.id} className={cn('h-11 px-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:tracking-normal', column === actionsColumn && PINNED_HEAD, column.headerClassName)}>
                  {column.header}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading
              ? Array.from({ length: skeletonRows }, (_, i) => (
                  <TableRow key={`s${i}`} className="hover:bg-transparent">
                    {columns.map((column) => (
                      <TableCell key={column.id} className="px-4 py-3.5">
                        <Skeleton className="h-4 w-full max-w-[10rem]" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              : rows.map((row, index) => (
                  <TableRow key={getRowKey(row)} className="group">
                    {columns.map((column) => (
                      <TableCell key={column.id} className={cn('px-4 py-3', column === actionsColumn && PINNED_CELL, column.className)}>
                        {column.cell(row, index)}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
          </TableBody>
        </Table>
      </div>

      {/* ---- phone: cards ---- */}
      <ul className="divide-y md:hidden" aria-busy={loading || undefined}>
        {loading
          ? Array.from({ length: Math.min(skeletonRows, 4) }, (_, i) => (
              <li key={`s${i}`} className="space-y-3 p-4">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-1/2" />
              </li>
            ))
          : rows.map((row, index) => (
              <li key={getRowKey(row)} className="space-y-3 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">{titleColumn.cell(row, index)}</div>
                  {actionsColumn && <div className="shrink-0">{actionsColumn.cell(row, index)}</div>}
                </div>
                {detailColumns.length > 0 && (
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-sm">
                    {detailColumns.map((column) => (
                      <div key={column.id} className="min-w-0">
                        <dt className="text-xs text-muted-foreground">{column.header}</dt>
                        <dd className="mt-0.5 break-words text-foreground">{column.cell(row, index)}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            ))}
      </ul>
    </div>
  )
}

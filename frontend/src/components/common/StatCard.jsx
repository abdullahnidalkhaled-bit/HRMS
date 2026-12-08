import { Link } from 'react-router-dom'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

const tones = {
  brand: 'bg-info-soft text-brand',
  teal: 'bg-teal-soft text-teal',
  navy: 'bg-primary/10 text-primary dark:bg-primary/25 dark:text-foreground',
  warning: 'bg-warning-soft text-warning',
}

/**
 * Stat tile: a label, one value, an optional hint line. Values are proportional figures (tabular figures are for columns).
 * A failed metric shows "—" with its reason, never a made-up number.
 */
export function StatCard({ icon: Icon, label, value, hint, loading, error, tone = 'brand', to }) {
  const body = (
    <div
      className={cn(
        'flex h-full items-start gap-4 rounded-xl border bg-card p-5 shadow-card transition-shadow',
        to && 'hover:shadow-pop focus-visible:outline-2',
      )}
    >
      <div className={cn('flex size-11 shrink-0 items-center justify-center rounded-lg', tones[tone])}>
        <Icon className="size-5" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm text-muted-foreground">{label}</p>
        {loading ? (
          <Skeleton className="mt-2 h-8 w-20" />
        ) : (
          <p className="mt-1 text-3xl font-semibold leading-none tracking-tight text-foreground" title={error ? error : undefined}>
            {error ? '—' : value}
          </p>
        )}
        {hint && !loading && <p className="mt-2 truncate text-xs text-muted-foreground">{error ?? hint}</p>}
      </div>
    </div>
  )

  return to ? (
    <Link to={to} className="block rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      {body}
    </Link>
  ) : (
    body
  )
}

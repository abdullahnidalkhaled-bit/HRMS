import { cn } from '@/lib/utils'

/**
 * `title` is the page's single <h1> (keep it plain text so the heading is read cleanly); `leading` is a decorative
 * element beside it (an avatar), `children` sits above it (a back link).
 */
export function PageHeader({ title, description, actions, leading, children, className }) {
  return (
    <header className={cn('flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between', className)}>
      <div className="flex min-w-0 items-center gap-4">
        {leading}
        <div className="min-w-0">
          {children}
          <h1 className="text-balance text-2xl font-semibold tracking-tight text-foreground">{title}</h1>
          {description && <div className="mt-1 max-w-2xl text-sm text-muted-foreground">{description}</div>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}

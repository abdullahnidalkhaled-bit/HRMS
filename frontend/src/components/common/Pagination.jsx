import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useLocale } from '@/contexts/LocaleContext'
import { formatNumber } from '@/utils/format'

const PAGE_SIZES = [10, 20, 50, 100] // the backend accepts 1..100

/** Pager for `{ page, limit, total, totalPages }` (the backend's `meta`). */
export function Pagination({ meta, onPageChange, onLimitChange, loading, className, hideWhenSingle = false }) {
  const { t } = useTranslation()
  const { lang } = useLocale()
  if (!meta || (hideWhenSingle && meta.totalPages <= 1)) return null

  const { page, limit, total } = meta
  const totalPages = Math.max(1, meta.totalPages)
  const from = total === 0 ? 0 : (page - 1) * limit + 1
  const to = Math.min(page * limit, total)
  const n = (value) => formatNumber(value, lang)

  return (
    <nav
      aria-label={t('pagination.label')}
      className={`flex flex-col items-center justify-between gap-3 sm:flex-row ${className ?? ''}`}
    >
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {t('pagination.showing', { from: n(from), to: n(to), total: n(total) })}
      </p>

      <div className="flex flex-wrap items-center justify-center gap-3">
        {onLimitChange && (
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">{t('pagination.perPage')}</span>
            <Select value={String(limit)} onValueChange={(value) => onLimitChange(Number(value))}>
              <SelectTrigger size="sm" className="w-[4.5rem]" aria-label={t('pagination.perPage')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAGE_SIZES.map((size) => (
                  <SelectItem key={size} value={String(size)}>
                    {n(size)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        <div className="flex items-center gap-1">
          <Button variant="outline" size="icon" className="size-9" onClick={() => onPageChange(1)} disabled={loading || page <= 1} aria-label={t('pagination.first')}>
            <ChevronsLeft className="rtl-flip size-4" aria-hidden="true" />
          </Button>
          <Button variant="outline" size="icon" className="size-9" onClick={() => onPageChange(page - 1)} disabled={loading || page <= 1} aria-label={t('pagination.previous')}>
            <ChevronLeft className="rtl-flip size-4" aria-hidden="true" />
          </Button>
          <span className="min-w-24 px-2 text-center text-sm tabular-nums">
            {t('pagination.pageOf', { page: n(page), pages: n(totalPages) })}
          </span>
          <Button variant="outline" size="icon" className="size-9" onClick={() => onPageChange(page + 1)} disabled={loading || page >= totalPages} aria-label={t('pagination.next')}>
            <ChevronRight className="rtl-flip size-4" aria-hidden="true" />
          </Button>
          <Button variant="outline" size="icon" className="size-9" onClick={() => onPageChange(totalPages)} disabled={loading || page >= totalPages} aria-label={t('pagination.last')}>
            <ChevronsRight className="rtl-flip size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </nav>
  )
}

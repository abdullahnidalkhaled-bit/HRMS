import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { addDays, isValidYmd, startOfMonth, todayYmd } from '@/utils/dates'

/**
 * From / to calendar days (YYYY-MM-DD, compared by the backend with `workDate`) plus quick presets.
 * The two dates always stay ordered: moving one past the other drags the other along, so the backend's rule
 * ("from" must not be after "to") can never be violated by this control.
 */
export function DateRangeFilter({ from, to, onChange }) {
  const { t } = useTranslation()
  const today = todayYmd()

  const presets = [
    { id: 'today', label: t('filters.today'), from: today, to: today },
    { id: 'week', label: t('filters.last7'), from: addDays(today, -6), to: today },
    { id: 'month30', label: t('filters.last30'), from: addDays(today, -29), to: today },
    { id: 'month', label: t('filters.thisMonth'), from: startOfMonth(today), to: today },
  ]

  const setFrom = (value) => {
    if (!isValidYmd(value)) return
    onChange({ from: value, to: to && value > to ? value : to })
  }
  const setTo = (value) => {
    if (!isValidYmd(value)) return
    onChange({ from: from && value < from ? value : from, to: value })
  }

  return (
    <div className="space-y-3">
      <div className="grid max-w-md grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="range-from">{t('filters.from')}</Label>
          <Input id="range-from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} dir="ltr" className="text-start rtl:text-right" />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="range-to">{t('filters.to')}</Label>
          <Input id="range-to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} dir="ltr" className="text-start rtl:text-right" />
        </div>
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label={t('filters.presets')}>
        {presets.map((preset) => {
          const active = preset.from === from && preset.to === to
          return (
            <Button
              key={preset.id}
              type="button"
              variant={active ? 'secondary' : 'outline'}
              size="sm"
              aria-pressed={active}
              onClick={() => onChange({ from: preset.from, to: preset.to })}
            >
              {preset.label}
            </Button>
          )
        })}
      </div>
    </div>
  )
}

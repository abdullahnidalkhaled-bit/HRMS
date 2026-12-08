import { useTranslation } from 'react-i18next'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { ChartTooltip } from './ChartParts'

const AXIS_TEXT = { fill: 'var(--muted-foreground)', fontSize: 12 }

/**
 * One-series column chart: thin columns (<= 24px) with a 4px rounded top on a hairline, recessive grid; only the peak and
 * the latest value carry a label, everything else is in the tooltip / table view.
 * The plot is always left-to-right (time axes read the same in both languages); the surrounding page flips with the language.
 */
export function ColumnChart({
  data,
  xKey,
  yKey,
  xTickFormatter,
  labelFormatter,
  valueFormatter = (v) => String(v),
  allowDecimals = false,
  height = 240,
  ariaLabel,
}) {
  const { t } = useTranslation()
  const max = Math.max(0, ...data.map((d) => d[yKey]))

  const renderLabel = ({ x, y, width, value, index }) => {
    if (!value || (value !== max && index !== data.length - 1)) return null
    return (
      <text x={x + width / 2} y={y - 6} textAnchor="middle" fill="var(--foreground)" fontSize={11} fontWeight={600}>
        {valueFormatter(value)}
      </text>
    )
  }

  return (
    <div dir="ltr" role="img" aria-label={ariaLabel} style={{ height }} className="relative w-full">
      {max === 0 && (
        <p dir="auto" className="pointer-events-none absolute inset-x-0 top-1/2 z-10 -translate-y-1/2 text-center text-sm text-muted-foreground">
          {t('charts.noData')}
        </p>
      )}
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 22, right: 4, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--chart-grid)" strokeWidth={1} />
          <XAxis
            dataKey={xKey}
            tickLine={false}
            axisLine={{ stroke: 'var(--border)' }}
            tick={AXIS_TEXT}
            tickFormatter={xTickFormatter}
            tickMargin={8}
            interval="preserveStartEnd"
          />
          <YAxis
            allowDecimals={allowDecimals}
            tickLine={false}
            axisLine={false}
            tick={AXIS_TEXT}
            width={36}
            tickFormatter={(value) => new Intl.NumberFormat('en-US', { notation: 'compact' }).format(value)}
          />
          <Tooltip
            cursor={{ fill: 'var(--muted)', opacity: 0.6 }}
            content={<ChartTooltip labelFormatter={labelFormatter} valueFormatter={valueFormatter} />}
          />
          <Bar
            dataKey={yKey}
            fill="var(--chart-1)"
            maxBarSize={24}
            radius={[4, 4, 0, 0]}
            isAnimationActive={false}
            label={renderLabel}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

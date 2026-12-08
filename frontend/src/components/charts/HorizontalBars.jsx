import { Bar, BarChart, CartesianGrid, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { ChartTooltip } from './ChartParts'

/**
 * Horizontal bars for a nominal breakdown (one series -> one colour for every bar; a value ramp on categories would
 * encode the same number twice). The value sits at the bar tip.
 */
export function HorizontalBars({ data, nameKey, valueKey, valueFormatter = (v) => String(v), seriesName, ariaLabel }) {
  const height = 36 * data.length + 24
  return (
    <div dir="ltr" role="img" aria-label={ariaLabel} style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} layout="vertical" margin={{ top: 4, right: 36, bottom: 4, left: 0 }}>
          <CartesianGrid horizontal={false} stroke="var(--chart-grid)" strokeWidth={1} />
          <XAxis type="number" hide allowDecimals={false} domain={[0, 'dataMax']} />
          <YAxis
            type="category"
            dataKey={nameKey}
            tickLine={false}
            axisLine={{ stroke: 'var(--border)' }}
            width={92}
            tick={{ fill: 'var(--muted-foreground)', fontSize: 12 }}
          />
          <Tooltip
            cursor={{ fill: 'var(--muted)', opacity: 0.6 }}
            content={<ChartTooltip valueFormatter={valueFormatter} seriesName={seriesName} />}
          />
          <Bar dataKey={valueKey} fill="var(--chart-1)" barSize={16} radius={[0, 4, 4, 0]} isAnimationActive={false}>
            <LabelList
              dataKey={valueKey}
              position="right"
              formatter={valueFormatter}
              fill="var(--foreground)"
              fontSize={12}
              fontWeight={600}
            />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

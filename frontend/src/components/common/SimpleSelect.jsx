import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

// Radix Select cannot use '' as a value, so "no selection" is represented by this sentinel and mapped back to ''.
const NONE = '__none__'

/**
 * Select over `options = [{ value, label }]`.
 * `emptyLabel` adds a first option meaning "no value" (e.g. "All roles" in a filter, "No unit" in a form); choosing it
 * reports `''`.
 */
export function SimpleSelect({
  value,
  onChange,
  options,
  emptyLabel,
  placeholder,
  disabled,
  id,
  className,
  size,
  'aria-label': ariaLabel,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
}) {
  return (
    <Select value={value ? value : emptyLabel ? NONE : ''} onValueChange={(next) => onChange(next === NONE ? '' : next)} disabled={disabled}>
      <SelectTrigger
        id={id}
        size={size}
        className={className ?? 'w-full'}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid}
        aria-describedby={ariaDescribedBy}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {emptyLabel && <SelectItem value={NONE}>{emptyLabel}</SelectItem>}
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

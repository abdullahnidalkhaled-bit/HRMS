import { useMemo } from 'react'
import { SimpleSelect } from '@/components/common/SimpleSelect'
import { unitPath } from '@/utils/tree'

/**
 * Select of organizational units, labelled with their full path ("Head office / Sales").
 * `value` is a unit id or '' (none). `exclude` removes units from the options (e.g. the unit itself and its subtree when
 * choosing a parent, so the user cannot pick a cycle the backend would refuse).
 */
export function UnitSelect({ units, value, onChange, emptyLabel, exclude, ...props }) {
  const options = useMemo(
    () =>
      units
        .filter((unit) => !exclude?.has(unit.id))
        .map((unit) => ({ value: unit.id, label: unitPath(unit) })),
    [units, exclude],
  )
  return <SimpleSelect value={value} onChange={onChange} options={options} emptyLabel={emptyLabel} {...props} />
}

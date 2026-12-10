import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { SimpleSelect } from '@/components/common/SimpleSelect'

/**
 * Select over the Organizations the backend listed (a SUPER_ADMIN's choice). An inactive Organization stays selectable - a SUPER_ADMIN
 * reviews and corrects its history - and is labelled as inactive.
 */
export function OrganizationSelect({ organizations, value, onChange, emptyLabel, ...props }) {
  const { t } = useTranslation()
  const options = useMemo(
    () => organizations.map((organization) => ({ value: organization.id, label: organization.isActive ? organization.name : `${organization.name} (${t('common.inactive')})` })),
    [organizations, t],
  )
  return <SimpleSelect value={value} onChange={onChange} options={options} emptyLabel={emptyLabel} {...props} />
}

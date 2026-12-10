import { useTranslation } from 'react-i18next'
import { roleHasUnit } from '@/utils/permissions'
import { unitPath } from '@/utils/tree'

/**
 * The name of the unit an account is in, from the units this user can see (active units only: the backend exposes no inactive one).
 *   - found                         -> its path ("Head office / Sales")
 *   - no unit, and the role has none -> "—" (an ADMIN or a SUPER_ADMIN belongs to no unit: that is not a gap)
 *   - no unit, a MANAGER / EMPLOYEE  -> "No unit" (a former employee, or an old record)
 *   - a unit id the tree does not list -> "Inactive or unavailable unit": it was deactivated or is outside this user's scope. Its name is
 *     NOT invented, and nothing else is shown in its place.
 * While the tree is still loading (`loading`) a known id shows an ellipsis instead of a wrong claim.
 */
export function UnitName({ unitId, role, unitsById, loading = false }) {
  const { t } = useTranslation()
  if (!unitId) return <span className="text-muted-foreground">{role && !roleHasUnit(role) ? '—' : t('common.noUnit')}</span>
  const unit = unitsById?.get(unitId)
  if (unit) return <>{unitPath(unit)}</>
  return <span className="text-muted-foreground">{loading ? '…' : t('common.unitUnavailable')}</span>
}

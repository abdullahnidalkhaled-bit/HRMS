import { useOrganizationDirectory } from '@/features/organizations/hooks'
import { usePermissions } from '@/hooks/usePermissions'

/**
 * Which Organization a page is acting in.
 *   - ADMIN, MANAGER, EMPLOYEE: always their own. The backend knows it; the UI never names it (naming another is a 403).
 *   - SUPER_ADMIN: they belong to none, so they choose. `requested` is the id from the page's URL; it is only honoured when it is one of the
 *     Organizations the backend listed. `required` pages (where a unit or an account is created) fall back to the first Organization so
 *     something that must belong to one never has none; filter pages leave it empty ("all Organizations").
 * The returned `organization` is the backend's own record (name, isActive): the UI shows an inactive Organization as inactive, and
 * leaves what to refuse to the backend.
 */
export function useOrganizationScope(requested, { required = false } = {}) {
  const { isSuperAdmin } = usePermissions()
  const directory = useOrganizationDirectory({ enabled: isSuperAdmin })

  const known = isSuperAdmin && requested && directory.byId.has(requested) ? requested : ''
  const organizationId = isSuperAdmin ? known || (required ? (directory.items[0]?.id ?? '') : '') : ''

  return {
    /** Does this user choose an Organization at all? */
    enabled: isSuperAdmin,
    organizationId,
    organization: directory.byId.get(organizationId) ?? null,
    directory,
    /** The Organizations are still loading (a required scope has no value yet). */
    pending: isSuperAdmin && directory.isLoading,
  }
}

import { useOrganizationDirectory } from '@/features/organizations/hooks'
import { usePermissions } from '@/hooks/usePermissions'

/**
 * Which Organization the list of administrators is narrowed to.
 *   - SUPER_ADMIN: belongs to none, so they may choose one. `requested` is the id from the page's URL; it is only honoured when it is one of the Organizations the
 *     backend listed; empty means "all Organizations".
 *   - everybody else: always their own, which the backend knows. The UI never names it (naming another is a 403), so `organizationId` stays empty and nothing is requested.
 * The returned `organization` is the backend's own record (name, isActive): the UI shows an inactive Organization as inactive, and leaves what to refuse to the backend.
 */
export function useOrganizationScope(requested) {
  const { isSuperAdmin } = usePermissions()
  const directory = useOrganizationDirectory({ enabled: isSuperAdmin })

  const organizationId = isSuperAdmin && requested && directory.byId.has(requested) ? requested : ''

  return {
    /** Does this user choose an Organization at all? */
    enabled: isSuperAdmin,
    organizationId,
    organization: directory.byId.get(organizationId) ?? null,
    directory,
  }
}

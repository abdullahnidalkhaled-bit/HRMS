import { useCallback, useMemo } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { can as roleCan } from '@/utils/permissions'

const NO_MODULES = []

/**
 * `can('users:create')` etc. These checks only decide what the UI shows; the backend authorizes every request again.
 *
 * The organization's state comes from GET /auth/me (see AuthContext): `isSetupPending` is true only for somebody who belongs to an organization whose first unit does
 * not exist yet, and `hasModule(code)` says whether an OPTIONAL module is effectively available to it (entitled AND activated: the backend's verdict, never the plan alone).
 */
export function usePermissions() {
  const { user } = useAuth()
  const role = user?.role
  const can = useCallback((ability) => roleCan(role, ability), [role])
  const organization = user?.organization ?? null
  const modules = useMemo(() => user?.modules ?? NO_MODULES, [user?.modules])
  const hasModule = useCallback((code) => modules.includes(code), [modules])
  return {
    role,
    can,
    organization,
    isSetupPending: role !== 'SUPER_ADMIN' && organization?.setupComplete === false,
    modules,
    hasModule,
    isSuperAdmin: role === 'SUPER_ADMIN',
    /** The platform identity: manages organizations and their subscriptions, and nothing operational. Same as isSuperAdmin. */
    isPlatformAdmin: role === 'SUPER_ADMIN',
    isAdmin: role === 'ADMIN',
    isManager: role === 'MANAGER',
    isEmployee: role === 'EMPLOYEE',
    /** SUPER_ADMIN and ADMIN: the administrators. */
    isAdministrator: role === 'SUPER_ADMIN' || role === 'ADMIN',
  }
}

import { useCallback } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { can as roleCan } from '@/utils/permissions'

/**
 * `can('users:create')` etc. These checks only decide what the UI shows; the backend authorizes every request again.
 */
export function usePermissions() {
  const { user } = useAuth()
  const role = user?.role
  const can = useCallback((ability) => roleCan(role, ability), [role])
  return {
    role,
    can,
    isSuperAdmin: role === 'SUPER_ADMIN',
    isAdmin: role === 'ADMIN',
    isManager: role === 'MANAGER',
    isEmployee: role === 'EMPLOYEE',
    /** SUPER_ADMIN and ADMIN: the administrators. */
    isAdministrator: role === 'SUPER_ADMIN' || role === 'ADMIN',
  }
}

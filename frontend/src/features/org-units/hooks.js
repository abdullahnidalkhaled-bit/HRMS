import { useMemo } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { usePermissions } from '@/hooks/usePermissions'
import { qk } from '@/lib/queryClient'
import * as orgUnitsService from '@/services/orgUnits.service'
import { flattenTree, indexUnits } from '@/utils/tree'

/**
 * The org tree the backend lets this user see (ADMIN: their Organization, MANAGER: own subtree, EMPLOYEE: own unit). The platform identity (SUPER_ADMIN) has no units and the
 * backend answers it 403, so the request is not even made for a role without the ability: every caller is covered here, not one by one.
 */
export function useOrgTree(options = {}) {
  const { can } = usePermissions()
  const { enabled = true, ...rest } = options
  return useQuery({
    queryKey: qk.orgUnits.tree(),
    queryFn: orgUnitsService.tree,
    staleTime: 60_000,
    ...rest,
    enabled: enabled && can('orgUnits:view'),
  })
}

/**
 * The tree, flattened, with a lookup by id: for names in tables and options in selects. Only ACTIVE units are in it (the backend
 * exposes no inactive unit), so `byId.get(id)` being undefined means "not an active unit you can see", never "no unit".
 */
export function useUnitDirectory(options) {
  const query = useOrgTree(options)
  const flat = useMemo(() => (query.data ? flattenTree(query.data) : []), [query.data])
  const byId = useMemo(() => indexUnits(flat), [flat])
  return { ...query, tree: query.data ?? [], flat, byId }
}

export function useOrgUnit(id, options) {
  return useQuery({ queryKey: qk.orgUnits.detail(id), queryFn: () => orgUnitsService.get(id), enabled: Boolean(id), ...options })
}

/** The managers of a unit (GET /org-units/:id/managers): { id, name, email, isActive }, inactive ones included. */
export function useUnitManagers(id, params, options) {
  return useQuery({
    queryKey: qk.orgUnits.managers(id, params),
    queryFn: () => orgUnitsService.managers(id, params),
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
    ...options,
  })
}

function useInvalidateOrg() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: qk.orgUnits.all })
}

export function useCreateOrgUnit() {
  const invalidate = useInvalidateOrg()
  return useMutation({ mutationFn: orgUnitsService.create, onSuccess: invalidate })
}

export function useUpdateOrgUnit() {
  const invalidate = useInvalidateOrg()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body }) => orgUnitsService.update(id, body),
    onSuccess: () => {
      invalidate()
      queryClient.invalidateQueries({ queryKey: qk.users.all }) // unit names are shown in user lists
    },
  })
}

/** Deactivates a unit (DELETE /org-units/:id). The row is kept; nobody is moved. */
export function useDeactivateOrgUnit() {
  const invalidate = useInvalidateOrg()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: orgUnitsService.deactivate,
    onSuccess: () => {
      invalidate()
      queryClient.invalidateQueries({ queryKey: qk.users.all })
      queryClient.invalidateQueries({ queryKey: qk.attendance.all })
    },
  })
}

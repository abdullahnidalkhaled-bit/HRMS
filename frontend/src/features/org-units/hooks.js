import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { qk } from '@/lib/queryClient'
import * as orgUnitsService from '@/services/orgUnits.service'
import { flattenTree, indexUnits } from '@/utils/tree'

/** The org tree the backend lets this user see (ADMIN: all, MANAGER: own subtree, EMPLOYEE: own unit). */
export function useOrgTree(options) {
  return useQuery({ queryKey: qk.orgUnits.tree, queryFn: orgUnitsService.tree, staleTime: 60_000, ...options })
}

/** The tree, flattened, with a lookup by id: for names in tables and options in selects. */
export function useUnitDirectory() {
  const query = useOrgTree()
  const flat = useMemo(() => (query.data ? flattenTree(query.data) : []), [query.data])
  const byId = useMemo(() => indexUnits(flat), [flat])
  return { ...query, tree: query.data ?? [], flat, byId }
}

export function useOrgUnit(id, options) {
  return useQuery({ queryKey: qk.orgUnits.detail(id), queryFn: () => orgUnitsService.get(id), enabled: Boolean(id), ...options })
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

export function useDeleteOrgUnit() {
  const invalidate = useInvalidateOrg()
  return useMutation({ mutationFn: orgUnitsService.remove, onSuccess: invalidate })
}

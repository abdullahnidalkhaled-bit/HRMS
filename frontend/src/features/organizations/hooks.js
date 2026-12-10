import { useMemo } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { qk } from '@/lib/queryClient'
import * as organizationsService from '@/services/organizations.service'

/** A page of Organizations (SUPER_ADMIN only: any other role is answered 403). */
export function useOrganizations(params, options) {
  return useQuery({
    queryKey: qk.organizations.list(params),
    queryFn: () => organizationsService.list(params),
    placeholderData: keepPreviousData,
    ...options,
  })
}

export function useOrganization(id, options) {
  return useQuery({ queryKey: qk.organizations.detail(id), queryFn: () => organizationsService.get(id), enabled: Boolean(id), ...options })
}

/**
 * Every Organization (up to the backend's page size of 100), with a lookup by id, for choosing one and for naming the Organization of an
 * account. Only a SUPER_ADMIN can read them: pass `{ enabled: false }` for anybody else.
 */
export function useOrganizationDirectory(options) {
  const query = useOrganizations({ limit: 100, page: 1 }, options)
  const items = useMemo(() => query.data?.data ?? [], [query.data])
  const byId = useMemo(() => new Map(items.map((organization) => [organization.id, organization])), [items])
  return { ...query, items, byId, truncated: (query.data?.meta?.total ?? 0) > items.length }
}

function useRefreshOrganizations() {
  const queryClient = useQueryClient()
  return (organization) => {
    if (organization?.id) queryClient.invalidateQueries({ queryKey: qk.organizations.detail(organization.id) })
    queryClient.invalidateQueries({ queryKey: qk.organizations.all })
    // an Organization's lifecycle changes what its people and units can do: everything read through it is stale
    queryClient.invalidateQueries({ queryKey: qk.users.all })
    queryClient.invalidateQueries({ queryKey: qk.orgUnits.all })
  }
}

export function useCreateOrganization() {
  const refresh = useRefreshOrganizations()
  return useMutation({ mutationFn: organizationsService.create, onSuccess: refresh })
}

export function useUpdateOrganization() {
  const refresh = useRefreshOrganizations()
  return useMutation({ mutationFn: ({ id, body }) => organizationsService.update(id, body), onSuccess: refresh })
}

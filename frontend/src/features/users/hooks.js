import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { buildEmployeeStatusPayload } from '@/features/users/payloads'
import { qk } from '@/lib/queryClient'
import * as usersService from '@/services/users.service'

export function useUsers(params, options) {
  return useQuery({
    queryKey: qk.users.list(params),
    queryFn: () => usersService.list(params),
    placeholderData: keepPreviousData, // the old page stays visible while the next one loads
    ...options,
  })
}

export function useUser(id, options) {
  return useQuery({ queryKey: qk.users.detail(id), queryFn: () => usersService.get(id), enabled: Boolean(id), ...options })
}

/** Total of users matching a filter, read from `meta.total` of a 1-row page (the backend has no counting endpoint). */
export function useUserCount(filters, options) {
  return useQuery({
    queryKey: qk.users.count(filters),
    queryFn: async () => (await usersService.list({ ...filters, page: 1, limit: 1 })).meta.total,
    ...options,
  })
}

function useRefreshUsers() {
  const queryClient = useQueryClient()
  return (user) => {
    if (user?.id) queryClient.setQueryData(qk.users.detail(user.id), user)
    queryClient.invalidateQueries({ queryKey: qk.users.all })
    queryClient.invalidateQueries({ queryKey: qk.orgUnits.all }) // member counts of units
  }
}

export function useCreateUser() {
  const refresh = useRefreshUsers()
  return useMutation({ mutationFn: usersService.create, onSuccess: refresh })
}

export function useUpdateUser() {
  const refresh = useRefreshUsers()
  return useMutation({ mutationFn: ({ id, body }) => usersService.update(id, body), onSuccess: refresh })
}

export function useDeactivateUser() {
  const refresh = useRefreshUsers()
  return useMutation({ mutationFn: usersService.deactivate, onSuccess: refresh })
}

/**
 * A MANAGER activating or deactivating an EMPLOYEE of their subtree: PATCH /users/:id with { isActive } only, both ways (DELETE is for administrators). Whatever the
 * answer, the lists are reloaded: a refusal (403 the employee left the subtree, 404 the account is gone) means what the screen shows is out of date.
 */
export function useSetEmployeeStatus() {
  const refresh = useRefreshUsers()
  return useMutation({
    mutationFn: ({ id, isActive }) => usersService.update(id, buildEmployeeStatusPayload(isActive)),
    onSuccess: refresh,
    onError: () => refresh(),
  })
}

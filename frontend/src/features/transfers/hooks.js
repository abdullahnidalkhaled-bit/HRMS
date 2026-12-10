import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { qk } from '@/lib/queryClient'
import * as managersService from '@/services/managers.service'
import * as transfersService from '@/services/transfers.service'

/** The transfer history of an employee, newest first (GET /users/:id/transfers). */
export function useTransferHistory(userId, params, options) {
  return useQuery({
    queryKey: qk.transfers.history(userId, params),
    queryFn: () => transfersService.history(userId, params),
    enabled: Boolean(userId),
    placeholderData: keepPreviousData,
    ...options,
  })
}

/** The manager assignment history of a manager, newest first (GET /managers/:id/assignments). */
export function useAssignmentHistory(managerId, params, options) {
  return useQuery({
    queryKey: qk.managerAssignments.history(managerId, params),
    queryFn: () => managersService.history(managerId, params),
    enabled: Boolean(managerId),
    placeholderData: keepPreviousData,
    ...options,
  })
}

// A transfer or an assignment changes who sees what: the user, the lists, the unit counts, the histories and the attendance a manager is shown.
function useRefreshPeople() {
  const queryClient = useQueryClient()
  return () => {
    for (const key of [qk.users.all, qk.orgUnits.all, qk.transfers.all, qk.managerAssignments.all, qk.attendance.all]) {
      queryClient.invalidateQueries({ queryKey: key })
    }
  }
}

/** POST /users/:id/transfer. The answer carries `changed`: false means nothing was written (already in that unit). */
export function useTransferEmployee() {
  const refresh = useRefreshPeople()
  return useMutation({ mutationFn: ({ id, body }) => transfersService.transfer(id, body), onSuccess: refresh })
}

/** PUT /managers/:id/assignment. Same `changed` semantics. */
export function useAssignManager() {
  const refresh = useRefreshPeople()
  return useMutation({ mutationFn: ({ id, body }) => managersService.assign(id, body), onSuccess: refresh })
}

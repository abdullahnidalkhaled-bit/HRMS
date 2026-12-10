import { QueryClient } from '@tanstack/react-query'
import { ApiError } from '@/services/apiClient'

// Retry only what can succeed on a second try: the server being momentarily unreachable. A 4xx (validation, 401, 403,
// 404, 409, 429) will not change by asking again.
const shouldRetry = (failureCount, error) => {
  if (failureCount >= 1) return false
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: shouldRetry,
      refetchOnWindowFocus: false,
    },
    mutations: { retry: false },
  },
})

// One place that lists every cache key, so a mutation can invalidate exactly what it changed.
export const qk = {
  users: {
    all: ['users'],
    list: (params) => ['users', 'list', params],
    detail: (id) => ['users', 'detail', id],
    count: (params) => ['users', 'count', params],
  },
  // The tree is keyed by the Organization it was asked for (a SUPER_ADMIN reads several; everybody else always gets their own),
  // so the data of one Organization can never be served for another.
  orgUnits: {
    all: ['org-units'],
    tree: (organizationId) => ['org-units', 'tree', organizationId ?? 'own'],
    detail: (id) => ['org-units', 'detail', id],
    managers: (id, params) => ['org-units', 'managers', id, params],
  },
  organizations: {
    all: ['organizations'],
    list: (params) => ['organizations', 'list', params],
    detail: (id) => ['organizations', 'detail', id],
  },
  transfers: {
    all: ['transfers'],
    history: (userId, params) => ['transfers', 'history', userId, params],
  },
  managerAssignments: {
    all: ['manager-assignments'],
    history: (managerId, params) => ['manager-assignments', 'history', managerId, params],
  },
  attendance: {
    all: ['attendance'],
    mine: (params) => ['attendance', 'mine', params],
    mineAll: (params) => ['attendance', 'mine-all', params],
    team: (params) => ['attendance', 'team', params],
    teamAll: (params) => ['attendance', 'team-all', params],
    dayCount: (day) => ['attendance', 'day-count', day],
    current: ['attendance', 'current'],
  },
}

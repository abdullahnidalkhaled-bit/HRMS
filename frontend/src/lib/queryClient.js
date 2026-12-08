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
  orgUnits: {
    all: ['org-units'],
    tree: ['org-units', 'tree'],
    detail: (id) => ['org-units', 'detail', id],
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

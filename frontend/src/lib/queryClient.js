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
  // The tree is always the caller's own (their Organization, their subtree, their unit), and the cache is cleared on every sign-in and sign-out, so one user's
  // tree is never served to another.
  orgUnits: {
    all: ['org-units'],
    tree: () => ['org-units', 'tree'],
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
  // Subscriptions and modules. Keys nest so that a mutation invalidates by PREFIX exactly what it changed: `organization(id)` is everything cached about one organization
  // (its subscription, modules, histories, exceptions), `organizations` is that for all of them (a plan or the catalog changed: which organizations are affected is the
  // backend's business), `plans` is every plan list.
  subscriptions: {
    catalog: ['subscriptions', 'catalog'],
    plans: ['subscriptions', 'plans'],
    planList: (params) => ['subscriptions', 'plans', params],
    organizations: ['subscriptions', 'organizations'],
    organization: (organizationId) => ['subscriptions', 'organizations', organizationId],
    organizationView: (organizationId) => ['subscriptions', 'organizations', organizationId, 'view'],
    organizationModules: (organizationId) => ['subscriptions', 'organizations', organizationId, 'modules'],
    subscriptionHistory: (organizationId, params) => ['subscriptions', 'organizations', organizationId, 'history', params],
    moduleHistory: (organizationId, code, params) => ['subscriptions', 'organizations', organizationId, 'module-history', code, params],
    exceptions: (organizationId, code, params) => ['subscriptions', 'organizations', organizationId, 'exceptions', code, params],
    own: ['subscriptions', 'own'],
  },
}

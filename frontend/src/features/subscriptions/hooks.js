import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { qk } from '@/lib/queryClient'
import * as subscriptionsService from '@/services/subscriptions.service'

// Reads. Every one of them is SUPER_ADMIN only except `useOwnSubscription` (ADMIN): a screen passes `{ enabled: false }` for anybody else, so a forbidden role asks for nothing.

export function useModuleCatalog(options) {
  return useQuery({ queryKey: qk.subscriptions.catalog, queryFn: subscriptionsService.listCatalog, ...options })
}

export function usePlans(params, options) {
  return useQuery({
    queryKey: qk.subscriptions.planList(params),
    queryFn: () => subscriptionsService.listPlans(params),
    placeholderData: keepPreviousData,
    ...options,
  })
}

/** The subscription of one organization with the state of every module of the catalog (plan includes / exception / entitled / activated / available). */
export function useOrganizationSubscription(organizationId, options) {
  return useQuery({
    queryKey: qk.subscriptions.organizationView(organizationId),
    queryFn: () => subscriptionsService.getSubscription(organizationId),
    enabled: Boolean(organizationId),
    ...options,
  })
}

export function useSubscriptionHistory(organizationId, params, options) {
  return useQuery({
    queryKey: qk.subscriptions.subscriptionHistory(organizationId, params),
    queryFn: () => subscriptionsService.getSubscriptionHistory(organizationId, params),
    enabled: Boolean(organizationId),
    ...options,
  })
}

export function useModuleHistory(organizationId, code, params, options) {
  return useQuery({
    queryKey: qk.subscriptions.moduleHistory(organizationId, code, params),
    queryFn: () => subscriptionsService.getModuleHistory(organizationId, code, params),
    enabled: Boolean(organizationId && code),
    ...options,
  })
}

export function useModuleExceptions(organizationId, code, params, options) {
  return useQuery({
    queryKey: qk.subscriptions.exceptions(organizationId, code, params),
    queryFn: () => subscriptionsService.listExceptions(organizationId, code, params),
    enabled: Boolean(organizationId && code),
    ...options,
  })
}

/** What an ADMIN reads about their own organization. */
export function useOwnSubscription(options) {
  return useQuery({ queryKey: qk.subscriptions.own, queryFn: subscriptionsService.getOwn, ...options })
}

// Invalidation: exactly what a mutation changed, never the whole cache.
//  - the catalog (a module renamed, offered or withdrawn) changes the plans' wording and every organization's module list: catalog + plans + every organization view;
//  - a plan or a plan's module changes the plans and, for every organization on that plan, its entitlements: plans + every organization view (the backend knows who is on
//    the plan, the list of an organization does not say, so all cached organization views are marked stale; they refetch only when they are on screen);
//  - an organization's own subscription / status / module / exception changes that organization's cached views only (subscription view, modules, histories, exceptions).
// The signed-in user's own `modules` (GET /auth/me) are not touched here: a SUPER_ADMIN has no organization, and an ADMIN's session is refreshed by the api client.

function useInvalidate() {
  const queryClient = useQueryClient()
  return {
    catalog: () => {
      queryClient.invalidateQueries({ queryKey: qk.subscriptions.catalog })
      queryClient.invalidateQueries({ queryKey: qk.subscriptions.plans })
      queryClient.invalidateQueries({ queryKey: qk.subscriptions.organizations })
    },
    plans: () => {
      queryClient.invalidateQueries({ queryKey: qk.subscriptions.plans })
      queryClient.invalidateQueries({ queryKey: qk.subscriptions.organizations })
    },
    organization: (organizationId) => queryClient.invalidateQueries({ queryKey: qk.subscriptions.organization(organizationId) }),
  }
}

export function useUpdateCatalogModule() {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: ({ code, body }) => subscriptionsService.updateCatalogModule(code, body), onSuccess: invalidate.catalog })
}

export function useCreatePlan() {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: subscriptionsService.createPlan, onSuccess: invalidate.plans })
}

export function useUpdatePlan() {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: ({ id, body }) => subscriptionsService.updatePlan(id, body), onSuccess: invalidate.plans })
}

export function useSetPlanModule() {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: ({ id, code, isIncluded }) => subscriptionsService.setPlanModule(id, code, { isIncluded }), onSuccess: invalidate.plans })
}

/** `planId` is always sent: a plan's id assigns or changes it, `null` removes it (the key is required by the backend). Activates no module. */
export function useSetSubscription() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ organizationId, planId }) => subscriptionsService.setSubscription(organizationId, { planId }),
    onSuccess: (_data, { organizationId }) => invalidate.organization(organizationId),
  })
}

export function useSetSubscriptionStatus() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ organizationId, status, reason }) => subscriptionsService.setSubscriptionStatus(organizationId, { status, reason }),
    onSuccess: (_data, { organizationId }) => invalidate.organization(organizationId),
  })
}

export function useSetOrganizationModule() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ organizationId, code, isEnabled }) => subscriptionsService.setOrganizationModule(organizationId, code, { isEnabled }),
    // a refused activation (409) leaves the state as it was but the screen may have been stale: refresh the organization's views either way
    onSettled: (_data, _error, { organizationId }) => invalidate.organization(organizationId),
  })
}

export function useGrantException() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ organizationId, code, reason }) => subscriptionsService.grantException(organizationId, code, { reason }),
    onSettled: (_data, _error, { organizationId }) => invalidate.organization(organizationId),
  })
}

export function useRevokeException() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ organizationId, code, reason }) => subscriptionsService.revokeException(organizationId, code, { reason }),
    onSettled: (_data, _error, { organizationId }) => invalidate.organization(organizationId),
  })
}

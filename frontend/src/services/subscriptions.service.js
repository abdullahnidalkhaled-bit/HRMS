import { api, cleanParams } from './apiClient'

// Subscriptions and optional modules. Everything here is SUPER_ADMIN only (the platform identity) except `getOwn`, the one read an ADMIN has. The backend decides what is
// AVAILABLE (organization_module_entitled / _effective in PostgreSQL); the UI only shows its verdicts (`entitled`, `enabled`, `effective`) next to the facts that explain them.
//
// module      = { id, code, name, description|null, isActive, createdAt, updatedAt }
// plan        = { id, code, name, description|null, isActive, moduleCodes, entitlements: [{ code, isActive }], createdAt, updatedAt }   (moduleCodes = the ACTIVE entitlements)
// moduleState = { code, name, catalogActive, planIncludes, activeException: { id, reason, createdAt, grantedBy: { id, name } } | null, entitled, enabled, activatedAt|null, effective }
//   entitled  the plan includes the module (or an active exception does), the subscription is ACTIVE and has a plan, the organization and the module are active
//   enabled   a SUPER_ADMIN activated the module for the organization (assigning a plan never does)
//   effective entitled AND enabled: the only meaning of "available"
// subscription view = { plan: { id, code, name, isActive, moduleCodes } | null, status: "ACTIVE" | "SUSPENDED" | null (no subscription), assignedAt|null, assignedBy: { id, name } | null,
//                       statusChangedAt|null, statusChangedBy: { id, name } | null, modules: [moduleState] }
// history row = { id, action, actor: { id, name } | null, before, after, reason|null, createdAt }

// ---- the module catalog (modules are not created through the API: the catalog is managed by releases) -------------------------------------------------------------------
// GET /api/modules -> { data: [module] }
export const listCatalog = () => api.get('/modules').then((res) => res.data)

// PATCH /api/modules/:code  body (strict, at least one): { name 2-100, description 1-500 | null, isActive } -> module. An inactive module is available to nobody, at once.
export const updateCatalogModule = (code, body) => api.patch(`/modules/${code}`, body).then((res) => res.data)

// ---- plans (never deleted; the code never changes) ------------------------------------------------------------------------------------------------------------------
// GET /api/subscription-plans  query: page, limit (<=100), isActive ("true"|"false") -> { data: [plan], meta }
export const listPlans = (params) => api.get('/subscription-plans', { params: cleanParams(params) }).then((res) => res.data)

// POST /api/subscription-plans  body (strict): { code ^[A-Z][A-Z0-9_]{1,63}$, name 2-100, description? 1-500, moduleCodes: [code] (0-50, each an ACTIVE catalog module) } -> 201 plan
//   400 INVALID_MODULE { details.unknown }, 409 MODULE_INACTIVE { details.inactive }, 409 PLAN_CODE_EXISTS. A plan describes entitlements and activates nothing.
export const createPlan = (body) => api.post('/subscription-plans', body).then((res) => res.data)

// PATCH /api/subscription-plans/:id  body (strict, at least one): { name, description | null, isActive } -> plan. An inactive plan cannot be assigned (409 PLAN_INACTIVE); the
//   organizations already on it keep what it entitles them to.
export const updatePlan = (id, body) => api.patch(`/subscription-plans/${id}`, body).then((res) => res.data)

// PUT /api/subscription-plans/:id/modules/:code  body: { isIncluded } -> plan. Switched on or off, never deleted; takes effect at once for every organization on the plan
//   (their activations are untouched). 409 MODULE_INACTIVE when adding a module that is not offered.
export const setPlanModule = (id, code, body) => api.put(`/subscription-plans/${id}/modules/${code}`, body).then((res) => res.data)

// ---- the subscription of ONE organization ---------------------------------------------------------------------------------------------------------------------------
// GET /api/organizations/:id/subscription -> subscription view (an organization without a subscription answers 200 with plan: null, status: null)
export const getSubscription = (organizationId) => api.get(`/organizations/${organizationId}/subscription`).then((res) => res.data)

// PUT /api/organizations/:id/subscription  body (strict): { planId: uuid | null } (the key is required; null = no plan) -> subscription view
//   Activates NO module. 409 PLAN_INACTIVE; 404 for an unknown plan or organization.
export const setSubscription = (organizationId, body) => api.put(`/organizations/${organizationId}/subscription`, body).then((res) => res.data)

// PATCH /api/organizations/:id/subscription  body (strict): { status: "ACTIVE" | "SUSPENDED", reason 3-500 } -> subscription view
//   SUSPENDED makes every optional module unavailable at once (exceptions do not override it); nothing is deleted. 404 when the organization has no subscription.
export const setSubscriptionStatus = (organizationId, body) => api.patch(`/organizations/${organizationId}/subscription`, body).then((res) => res.data)

// GET /api/organizations/:id/subscription/history  query: page, limit -> { data: [history row], meta } newest first (the audit trail of the subscription)
export const getSubscriptionHistory = (organizationId, params) =>
  api.get(`/organizations/${organizationId}/subscription/history`, { params: cleanParams(params) }).then((res) => res.data)

// ---- the modules of ONE organization -------------------------------------------------------------------------------------------------------------------------------
// GET /api/organizations/:id/modules -> { data: [moduleState] } (every module of the catalog)
export const listOrganizationModules = (organizationId) => api.get(`/organizations/${organizationId}/modules`).then((res) => res.data)

// PUT /api/organizations/:id/modules/:code  body (strict): { isEnabled } -> moduleState. Activating needs the organization's entitlement: 409 MODULE_NOT_ENTITLED,
//   SUBSCRIPTION_REQUIRED, SUBSCRIPTION_SUSPENDED, MODULE_INACTIVE, ORGANIZATION_INACTIVE. Deactivating is always allowed.
export const setOrganizationModule = (organizationId, code, body) => api.put(`/organizations/${organizationId}/modules/${code}`, body).then((res) => res.data)

// GET /api/organizations/:id/modules/:code/history  query: page, limit -> { data: [history row], meta } (activations and deactivations)
export const getModuleHistory = (organizationId, code, params) =>
  api.get(`/organizations/${organizationId}/modules/${code}/history`, { params: cleanParams(params) }).then((res) => res.data)

// GET /api/organizations/:id/modules/:code/exceptions  query: status ("active" | "all", default all), page, limit
//   -> { data: [{ id, moduleCode, reason, grantedBy, createdAt, revokedAt|null, revokedBy, revokeReason|null }], meta } newest first
export const listExceptions = (organizationId, code, params) =>
  api.get(`/organizations/${organizationId}/modules/${code}/exceptions`, { params: cleanParams(params) }).then((res) => res.data)

// POST /api/organizations/:id/modules/:code/exception  body (strict): { reason 3-500 } -> 201 { id, moduleCode, reason, createdAt }
//   An exception grants ENTITLEMENT only (and only while the subscription is ACTIVE and has a plan); it never activates. 409 MODULE_INACTIVE, 409 MODULE_EXCEPTION_EXISTS.
export const grantException = (organizationId, code, body) => api.post(`/organizations/${organizationId}/modules/${code}/exception`, body).then((res) => res.data)

// DELETE /api/organizations/:id/modules/:code/exception  body (strict): { reason 3-500 } -> { id, moduleCode, reason, createdAt, revokedAt, revokeReason }
//   The reason travels in a JSON BODY on the DELETE (on purpose, backend side): axios needs it as `data`. 404 when there is no active exception.
export const revokeException = (organizationId, code, body) => api.delete(`/organizations/${organizationId}/modules/${code}/exception`, { data: body }).then((res) => res.data)

// ---- what an ADMIN may read about THEIR OWN organization --------------------------------------------------------------------------------------------------------------
// GET /api/subscription (ADMIN only; the organization is the authenticated user's, never a parameter)
//   -> { plan: { code, name, moduleCodes } | null, status: "ACTIVE" | "SUSPENDED" | null, assignedAt|null, modules: [{ code, name, entitled, enabled, effective }] }
//   No ids, no exception reasons, no names of whoever changed something.
export const getOwn = () => api.get('/subscription').then((res) => res.data)

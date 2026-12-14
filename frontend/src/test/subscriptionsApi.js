import { fail, pageOf, reply } from './fakeApi'

// A STATEFUL fake of the subscription endpoints (backend: src/modules/subscriptions, docs/SUBSCRIPTIONS-AND-MODULES.md). It keeps the catalog, the plans and every
// organization's subscription, activations and exceptions, and applies the backend's rules, so a test exercises behaviour instead of canned answers:
//   entitled  = organization active AND module active AND subscription ACTIVE AND it has a plan AND (the plan includes the module OR an active exception)
//   effective = entitled AND the module is activated
//   - assigning or changing a plan activates NOTHING; an exception entitles but never activates; a suspension makes every module unavailable (exceptions included);
//   - activating needs the entitlement (409 in the backend's precedence); deactivating is always allowed;
//   - every body is STRICT (an unknown key, a missing key or a short reason is a 400), so a test that checks a request body also fails on an extra field;
//   - platform routes answer 403 to anybody but a SUPER_ADMIN, and GET /subscription to anybody but an ADMIN.
// The seed shapes are the shapes of the API; nothing else is invented.

const PLATFORM = { id: 'user-sam', name: 'Sam Super' }

export const catalogModule = (code, name, overrides = {}) => ({
  id: `module-${code.toLowerCase()}`,
  code,
  name,
  description: null,
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

/** `included`: the codes the plan entitles; `notIncluded`: codes whose PlanModule row exists but is switched off. */
export const seedPlan = (id, code, name, included = [], overrides = {}) => ({ id, code, name, description: null, isActive: true, included, notIncluded: [], ...overrides })

/**
 * `subscription`: undefined = none; `{ planId, status }` otherwise (planId null = a subscription with no plan).
 * `enabled`: the codes activated; `exceptions`: [{ code, reason }] granted and still active.
 */
export const seedOrganization = (id, name, { isActive = true, subscription, enabled = [], exceptions = [] } = {}) => ({ id, name, isActive, subscription, enabled, exceptions })

export function installSubscriptionsBackend(api, { role = 'SUPER_ADMIN', modules, plans, organizations = [], ownOrganizationId = null } = {}) {
  let tick = 0
  let counter = 0
  const clock = () => new Date(Date.UTC(2026, 11, 14, 10, 0, tick++)).toISOString()
  const uid = (prefix) => `${prefix}-${String(++counter).padStart(3, '0')}`

  const state = {
    modules: (modules ?? [catalogModule('ATTENDANCE', 'Attendance', { description: 'Check in and out' }), catalogModule('PAYROLL', 'Payroll')]).map((m) => ({ ...m })),
    plans: (plans ?? []).map(({ included, notIncluded, ...rest }) => ({
      ...rest,
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      entitlements: new Map([...included.map((code) => [code, true]), ...notIncluded.map((code) => [code, false])]),
    })),
    organizations: new Map(),
    audit: [],
  }
  for (const seed of organizations) {
    state.organizations.set(seed.id, {
      id: seed.id,
      name: seed.name,
      isActive: seed.isActive,
      subscription: seed.subscription
        ? { planId: seed.subscription.planId ?? null, status: seed.subscription.status ?? 'ACTIVE', assignedAt: '2026-02-01T09:00:00.000Z', assignedBy: PLATFORM, statusChangedAt: null, statusChangedBy: null }
        : null,
      activations: new Map(seed.enabled.map((code) => [code, { isEnabled: true, activatedAt: '2026-02-02T09:00:00.000Z' }])),
      exceptions: seed.exceptions.map((e) => ({ id: uid('exception'), code: e.code, reason: e.reason, grantedBy: PLATFORM, createdAt: '2026-02-03T09:00:00.000Z', revokedAt: null, revokedBy: null, revokeReason: null })),
    })
  }

  // ---- the rules --------------------------------------------------------------------------------------------------------------------------------------
  const findModule = (code) => state.modules.find((m) => m.code === code)
  const findPlan = (id) => state.plans.find((p) => p.id === id)
  const organizationOr404 = (id) => state.organizations.get(id) ?? (() => { throw fail(404, 'NOT_FOUND', 'Organization not found') })()
  const activeException = (org, code) => org.exceptions.find((e) => e.code === code && e.revokedAt === null) ?? null
  const planIncludes = (org, code) => Boolean(org.subscription?.planId && findPlan(org.subscription.planId)?.entitlements.get(code) === true)
  const isEnabled = (org, code) => org.activations.get(code)?.isEnabled === true
  const isEntitled = (org, code) => {
    const module = findModule(code)
    const subscription = org.subscription
    if (!org.isActive || !module?.isActive || !subscription || subscription.status !== 'ACTIVE' || !subscription.planId) return false
    return planIncludes(org, code) || activeException(org, code) !== null
  }
  const isEffective = (org, code) => isEntitled(org, code) && isEnabled(org, code)

  const describeModule = (org, module) => {
    const exception = activeException(org, module.code)
    return {
      code: module.code,
      name: module.name,
      catalogActive: module.isActive,
      planIncludes: planIncludes(org, module.code),
      activeException: exception ? { id: exception.id, reason: exception.reason, createdAt: exception.createdAt, grantedBy: exception.grantedBy } : null,
      entitled: isEntitled(org, module.code),
      enabled: isEnabled(org, module.code),
      activatedAt: org.activations.get(module.code)?.activatedAt ?? null,
      effective: isEffective(org, module.code),
    }
  }
  const describePlan = (plan) => ({
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description,
    isActive: plan.isActive,
    moduleCodes: [...plan.entitlements].filter(([, active]) => active).map(([code]) => code),
    entitlements: [...plan.entitlements].map(([code, isActive]) => ({ code, isActive })),
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  })
  const describeSubscription = (org) => {
    const subscription = org.subscription
    const plan = subscription?.planId ? findPlan(subscription.planId) : null
    return {
      plan: plan ? { id: plan.id, code: plan.code, name: plan.name, isActive: plan.isActive, moduleCodes: describePlan(plan).moduleCodes } : null,
      status: subscription?.status ?? null,
      assignedAt: subscription?.assignedAt ?? null,
      assignedBy: subscription?.assignedBy ?? null,
      statusChangedAt: subscription?.statusChangedAt ?? null,
      statusChangedBy: subscription?.statusChangedBy ?? null,
      modules: state.modules.map((module) => describeModule(org, module)),
    }
  }

  const record = (org, entity, action, { before = null, after = null, reason = null, code = null } = {}) =>
    state.audit.unshift({ id: uid('audit'), action, actor: PLATFORM, before, after, reason, createdAt: clock(), organizationId: org.id, entity, code })
  const publicRow = ({ id, action, actor, before, after, reason, createdAt }) => ({ id, action, actor, before, after, reason, createdAt })
  const historyOf = (org, entity, code) => state.audit.filter((row) => row.organizationId === org.id && row.entity === entity && (code === null || row.code === code)).map(publicRow)
  const planCodeOf = (subscription) => (subscription?.planId ? findPlan(subscription.planId).code : null)

  // ---- strict bodies ---------------------------------------------------------------------------------------------------------------------------------
  const invalid = (field, message) => fail(400, 'VALIDATION_ERROR', 'Validation failed', [{ field, message }])
  const strictBody = (body, required, optional = []) => {
    const keys = Object.keys(body ?? {})
    for (const key of required) if (!keys.includes(key)) throw invalid(key, 'Required')
    for (const key of keys) if (![...required, ...optional].includes(key)) throw invalid(key, 'Unrecognized key')
    return body
  }
  const reasonOf = (body) => {
    strictBody(body, ['reason'])
    const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (reason.length < 3 || reason.length > 500) throw invalid('reason', 'Reason must be 3-500 characters')
    return reason
  }
  const platformOnly = (handler) => (request) => {
    if (role !== 'SUPER_ADMIN') throw fail(403, 'FORBIDDEN', 'Forbidden')
    return handler(request)
  }

  // ---- the catalog -----------------------------------------------------------------------------------------------------------------------------------
  api.get('/modules', platformOnly(() => ({ data: state.modules.map((m) => ({ ...m })) })))
  api.patch(
    '/modules/:code',
    platformOnly(({ params, body }) => {
      const module = findModule(params.code) ?? (() => { throw fail(404, 'NOT_FOUND', 'Module not found') })()
      const keys = Object.keys(body ?? {})
      if (keys.length === 0) throw invalid('body', 'At least one field is required')
      strictBody(body, [], ['name', 'description', 'isActive'])
      if ('name' in body && (typeof body.name !== 'string' || body.name.trim().length < 2)) throw invalid('name', 'Name must be 2-100 characters')
      Object.assign(module, body, { updatedAt: clock() })
      return { ...module }
    }),
  )

  // ---- plans -----------------------------------------------------------------------------------------------------------------------------------------
  api.get(
    '/subscription-plans',
    platformOnly(({ query }) => {
      const rows = state.plans.filter((p) => query.isActive === undefined || String(p.isActive) === query.isActive).map(describePlan)
      return pageOf(rows, { limit: Number(query.limit ?? 20) })
    }),
  )
  api.post(
    '/subscription-plans',
    platformOnly(({ body }) => {
      strictBody(body, ['code', 'name', 'moduleCodes'], ['description'])
      if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(body.code)) throw invalid('code', 'Invalid code')
      if (typeof body.name !== 'string' || body.name.trim().length < 2) throw invalid('name', 'Name must be 2-100 characters')
      if (!Array.isArray(body.moduleCodes)) throw invalid('moduleCodes', 'Expected an array')
      const unknown = body.moduleCodes.filter((code) => !findModule(code))
      if (unknown.length > 0) throw fail(400, 'INVALID_MODULE', 'Unknown module', { unknown })
      const inactive = body.moduleCodes.filter((code) => !findModule(code).isActive)
      if (inactive.length > 0) throw fail(409, 'MODULE_INACTIVE', 'Module not offered', { inactive })
      if (state.plans.some((p) => p.code === body.code)) throw fail(409, 'PLAN_CODE_EXISTS', 'Plan code exists')
      const plan = {
        id: uid('plan'),
        code: body.code,
        name: body.name,
        description: body.description ?? null,
        isActive: true,
        createdAt: clock(),
        updatedAt: clock(),
        entitlements: new Map(body.moduleCodes.map((code) => [code, true])),
      }
      state.plans.push(plan)
      return reply(201, describePlan(plan))
    }),
  )
  api.patch(
    '/subscription-plans/:id',
    platformOnly(({ params, body }) => {
      const plan = findPlan(params.id) ?? (() => { throw fail(404, 'NOT_FOUND', 'Plan not found') })()
      if (Object.keys(body ?? {}).length === 0) throw invalid('body', 'At least one field is required')
      strictBody(body, [], ['name', 'description', 'isActive'])
      Object.assign(plan, body, { updatedAt: clock() })
      return describePlan(plan)
    }),
  )
  api.put(
    '/subscription-plans/:id/modules/:code',
    platformOnly(({ params, body }) => {
      const plan = findPlan(params.id) ?? (() => { throw fail(404, 'NOT_FOUND', 'Plan not found') })()
      const module = findModule(params.code) ?? (() => { throw fail(404, 'NOT_FOUND', 'Module not found') })()
      strictBody(body, ['isIncluded'])
      if (body.isIncluded && !module.isActive) throw fail(409, 'MODULE_INACTIVE', 'Module not offered')
      plan.entitlements.set(module.code, body.isIncluded === true)
      return describePlan(plan)
    }),
  )

  // ---- the subscription of an organization ---------------------------------------------------------------------------------------------------------------
  api.get('/organizations/:id/subscription', platformOnly(({ params }) => describeSubscription(organizationOr404(params.id))))
  api.put(
    '/organizations/:id/subscription',
    platformOnly(({ params, body }) => {
      const org = organizationOr404(params.id)
      strictBody(body, ['planId'])
      const plan = body.planId === null ? null : (findPlan(body.planId) ?? (() => { throw fail(404, 'NOT_FOUND', 'Plan not found') })())
      if (plan && !plan.isActive) throw fail(409, 'PLAN_INACTIVE', 'Plan is not active')
      const before = org.subscription && { planCode: planCodeOf(org.subscription), status: org.subscription.status }
      if ((org.subscription?.planId ?? null) === (plan?.id ?? null)) return describeSubscription(org)
      const action = !plan ? 'ORGANIZATION_SUBSCRIPTION_REMOVED' : org.subscription?.planId ? 'ORGANIZATION_SUBSCRIPTION_CHANGED' : 'ORGANIZATION_SUBSCRIPTION_ASSIGNED'
      org.subscription = {
        status: 'ACTIVE',
        statusChangedAt: null,
        statusChangedBy: null,
        ...org.subscription,
        planId: plan?.id ?? null,
        assignedAt: clock(),
        assignedBy: PLATFORM,
      }
      record(org, 'OrganizationSubscription', action, { before, after: { planCode: plan?.code ?? null, status: org.subscription.status } })
      return describeSubscription(org) // activates NO module: no activation row is touched
    }),
  )
  api.patch(
    '/organizations/:id/subscription',
    platformOnly(({ params, body }) => {
      const org = organizationOr404(params.id)
      strictBody(body, ['status', 'reason'])
      if (!['ACTIVE', 'SUSPENDED'].includes(body.status)) throw invalid('status', 'Invalid status')
      const reason = reasonOf({ reason: body.reason })
      if (!org.subscription) throw fail(404, 'NOT_FOUND', 'This organization has no subscription')
      if (org.subscription.status === body.status) return describeSubscription(org)
      const before = { planCode: planCodeOf(org.subscription), status: org.subscription.status }
      Object.assign(org.subscription, { status: body.status, statusChangedAt: clock(), statusChangedBy: PLATFORM })
      record(org, 'OrganizationSubscription', body.status === 'SUSPENDED' ? 'ORGANIZATION_SUBSCRIPTION_SUSPENDED' : 'ORGANIZATION_SUBSCRIPTION_REACTIVATED', {
        before,
        after: { planCode: planCodeOf(org.subscription), status: body.status },
        reason,
      })
      return describeSubscription(org)
    }),
  )
  api.get(
    '/organizations/:id/subscription/history',
    platformOnly(({ params, query }) => pageOf(historyOf(organizationOr404(params.id), 'OrganizationSubscription', null), { limit: Number(query.limit ?? 20) })),
  )

  // ---- the modules of an organization ----------------------------------------------------------------------------------------------------------------------
  api.get('/organizations/:id/modules', platformOnly(({ params }) => ({ data: describeSubscription(organizationOr404(params.id)).modules })))
  api.put(
    '/organizations/:id/modules/:code',
    platformOnly(({ params, body }) => {
      const org = organizationOr404(params.id)
      const module = findModule(params.code) ?? (() => { throw fail(404, 'NOT_FOUND', 'Module not found') })()
      strictBody(body, ['isEnabled'])
      if (typeof body.isEnabled !== 'boolean') throw invalid('isEnabled', 'Expected a boolean')
      if (body.isEnabled && !isEnabled(org, module.code)) {
        // the backend's precedence
        if (!org.isActive) throw fail(409, 'ORGANIZATION_INACTIVE', 'Organization is not active')
        if (!module.isActive) throw fail(409, 'MODULE_INACTIVE', 'Module is not offered')
        if (!org.subscription || !org.subscription.planId) throw fail(409, 'SUBSCRIPTION_REQUIRED', 'No subscription plan')
        if (org.subscription.status !== 'ACTIVE') throw fail(409, 'SUBSCRIPTION_SUSPENDED', 'Subscription suspended')
        if (!isEntitled(org, module.code)) throw fail(409, 'MODULE_NOT_ENTITLED', 'Not entitled')
      }
      if (isEnabled(org, module.code) !== body.isEnabled) {
        const previous = org.activations.get(module.code)
        org.activations.set(module.code, { isEnabled: body.isEnabled, activatedAt: body.isEnabled ? clock() : (previous?.activatedAt ?? null) })
        record(org, 'OrganizationModule', body.isEnabled ? 'ORGANIZATION_MODULE_ENABLED' : 'ORGANIZATION_MODULE_DISABLED', {
          before: { moduleCode: module.code, isEnabled: !body.isEnabled },
          after: { moduleCode: module.code, isEnabled: body.isEnabled },
          code: module.code,
        })
      }
      return describeModule(org, module)
    }),
  )
  api.get(
    '/organizations/:id/modules/:code/history',
    platformOnly(({ params, query }) => pageOf(historyOf(organizationOr404(params.id), 'OrganizationModule', params.code), { limit: Number(query.limit ?? 20) })),
  )
  api.get(
    '/organizations/:id/modules/:code/exceptions',
    platformOnly(({ params, query }) => {
      const org = organizationOr404(params.id)
      const rows = org.exceptions
        .filter((e) => e.code === params.code && (query.status !== 'active' || e.revokedAt === null))
        .map((e) => ({ id: e.id, moduleCode: e.code, reason: e.reason, grantedBy: e.grantedBy, createdAt: e.createdAt, revokedAt: e.revokedAt, revokedBy: e.revokedBy, revokeReason: e.revokeReason }))
        .reverse()
      return pageOf(rows, { limit: Number(query.limit ?? 20) })
    }),
  )
  api.post(
    '/organizations/:id/modules/:code/exception',
    platformOnly(({ params, body }) => {
      const org = organizationOr404(params.id)
      const module = findModule(params.code) ?? (() => { throw fail(404, 'NOT_FOUND', 'Module not found') })()
      const reason = reasonOf(body)
      if (!module.isActive) throw fail(409, 'MODULE_INACTIVE', 'Module is not offered')
      if (activeException(org, module.code)) throw fail(409, 'MODULE_EXCEPTION_EXISTS', 'An active exception exists')
      const exception = { id: uid('exception'), code: module.code, reason, grantedBy: PLATFORM, createdAt: clock(), revokedAt: null, revokedBy: null, revokeReason: null }
      org.exceptions.push(exception) // entitles; activates nothing
      record(org, 'OrganizationModuleException', 'MODULE_EXCEPTION_GRANTED', { after: { moduleCode: module.code, reason }, reason, code: module.code })
      return reply(201, { id: exception.id, moduleCode: module.code, reason, createdAt: exception.createdAt })
    }),
  )
  api.delete(
    '/organizations/:id/modules/:code/exception',
    platformOnly(({ params, body }) => {
      const org = organizationOr404(params.id)
      const reason = reasonOf(body) // the reason travels in the DELETE's JSON body
      const exception = activeException(org, params.code) ?? (() => { throw fail(404, 'NOT_FOUND', 'No active exception') })()
      Object.assign(exception, { revokedAt: clock(), revokedBy: PLATFORM, revokeReason: reason })
      record(org, 'OrganizationModuleException', 'MODULE_EXCEPTION_REVOKED', { before: { moduleCode: params.code, reason: exception.reason }, reason, code: params.code })
      return { id: exception.id, moduleCode: exception.code, reason: exception.reason, createdAt: exception.createdAt, revokedAt: exception.revokedAt, revokeReason: reason }
    }),
  )

  // ---- what an ADMIN reads about their own organization ----------------------------------------------------------------------------------------------------
  api.get('/subscription', () => {
    if (role !== 'ADMIN') throw fail(403, 'FORBIDDEN', 'Forbidden')
    const org = state.organizations.get(ownOrganizationId) ?? (() => { throw fail(404, 'NOT_FOUND', 'Organization not found') })()
    const view = describeSubscription(org)
    return {
      plan: view.plan ? { code: view.plan.code, name: view.plan.name, moduleCodes: view.plan.moduleCodes } : null,
      status: view.status,
      assignedAt: view.assignedAt,
      modules: view.modules.map(({ code, name, entitled, enabled, effective }) => ({ code, name, entitled, enabled, effective })),
    }
  })

  return {
    state,
    /** The backend's verdicts, for assertions: `entitled` / `effective` of one module of one organization. */
    entitled: (organizationId, code) => isEntitled(state.organizations.get(organizationId), code),
    effective: (organizationId, code) => isEffective(state.organizations.get(organizationId), code),
    organization: (id) => state.organizations.get(id),
    plan: (id) => findPlan(id),
  }
}

/** The calls that reached a subscription endpoint (catalog, plans, an organization's subscription or modules, an ADMIN's own subscription): none for a role that may not see them. */
export const SUBSCRIPTION_PATH = /^\/(modules|subscription|subscription-plans)(\/|$)|^\/organizations\/[^/]+\/(subscription|modules)(\/|$)/
export const subscriptionCalls = (api) => api.calls.filter((call) => SUBSCRIPTION_PATH.test(call.path))

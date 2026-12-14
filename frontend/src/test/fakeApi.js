import { AxiosError } from 'axios'
import { api } from '@/services/apiClient'

// A fake HTTP backend for the tests. It plugs in as the adapter of the app's own axios instance, so the REAL api client
// (interceptors, error mapping), services, hooks and pages run; only the network is replaced. A handler receives
// { params, query, body, headers } and returns a value (200), `reply(status, data)` or throws `fail(...)`.
//
// The fixtures below mirror the shapes the backend really sends (see docs/API-INTEGRATION.md). Do not invent fields here:
// a test that needs a field the backend does not send is testing the wrong thing.

export class Reply {
  constructor(status, data, headers = {}) {
    this.status = status
    this.data = data
    this.headers = headers
  }
}

/** A successful answer with a chosen status (201, 204...). */
export const reply = (status, data, headers) => new Reply(status, data, headers)

/** The backend's error answer: { error: { code, message, details?, requestId } }. */
export const fail = (status, code, message = code, details, headers) =>
  new Reply(status, { error: { code, message, ...(details !== undefined ? { details } : {}), requestId: 'req-test-1' } }, headers)

const compile = (pattern) => {
  const names = []
  const source = pattern.replace(/:[A-Za-z]+/g, (match) => {
    names.push(match.slice(1))
    return '([^/]+)'
  })
  return { regex: new RegExp(`^${source}$`), names }
}

export function createFakeApi() {
  const routes = []
  const calls = []
  const pending = new Set()

  const on = (method, pattern, handler) => {
    routes.unshift({ method: method.toUpperCase(), ...compile(pattern), handler }) // the newest handler wins
    return handler
  }

  // A default answer: used only when no test registered a handler for the same route.
  const fallback = (method, pattern, handler) => routes.push({ method: method.toUpperCase(), ...compile(pattern), handler })

  const adapter = async (config) => {
    const method = (config.method ?? 'get').toUpperCase()
    const url = new URL(config.url, 'http://fake.test')
    const path = url.pathname.replace(/^\/api/, '')
    // on the wire every query value is a STRING ("true", "20"): the handlers see what the backend would
    const query = { ...Object.fromEntries(url.searchParams), ...Object.fromEntries(Object.entries(config.params ?? {}).map(([key, value]) => [key, String(value)])) }
    let body
    try {
      body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data
    } catch {
      body = config.data
    }

    const call = { method, path, query, body, headers: { ...config.headers } }
    calls.push(call)

    // like a real router: a literal route ("/org-units/tree") beats a parameter route ("/org-units/:id"); among equals the newest wins
    const route = routes.filter((r) => r.method === method && r.regex.test(path)).sort((a, b) => a.names.length - b.names.length)[0]
    let result
    if (!route) {
      result = fail(404, 'NOT_FOUND', `no fake handler for ${method} ${path}`)
    } else {
      const match = route.regex.exec(path)
      const params = Object.fromEntries(route.names.map((name, i) => [name, decodeURIComponent(match[i + 1])]))
      try {
        const promise = Promise.resolve(route.handler({ params, query, body, headers: call.headers }))
        pending.add(promise)
        result = await promise.finally(() => pending.delete(promise))
      } catch (error) {
        if (error instanceof Reply) result = error
        else throw error
      }
    }

    const reply_ = result instanceof Reply ? result : new Reply(200, result)
    const response = { data: reply_.data, status: reply_.status, statusText: String(reply_.status), headers: reply_.headers, config, request: {} }
    call.status = reply_.status
    if (reply_.status >= 400) {
      throw new AxiosError(`Request failed with status code ${reply_.status}`, reply_.status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST', config, {}, response)
    }
    return response
  }

  const previous = api.defaults.adapter
  api.defaults.adapter = adapter

  return {
    on,
    fallback,
    get: (pattern, handler) => on('GET', pattern, handler),
    post: (pattern, handler) => on('POST', pattern, handler),
    put: (pattern, handler) => on('PUT', pattern, handler),
    patch: (pattern, handler) => on('PATCH', pattern, handler),
    delete: (pattern, handler) => on('DELETE', pattern, handler),
    calls,
    /** The calls made so far to one endpoint, e.g. `api.callsTo('POST', '/attendance/check-in')`. */
    callsTo: (method, path) => calls.filter((c) => c.method === method.toUpperCase() && c.path === path),
    restore: () => {
      api.defaults.adapter = previous
    },
  }
}

// ---- fixtures: the shapes of the real API ------------------------------------------------------------------------------
let counter = 0
const uid = (prefix) => `${prefix}-${String(++counter).padStart(4, '0')}`
export const resetFixtureIds = () => {
  counter = 0
}

export const ISO = (value) => new Date(value).toISOString()

export const makeUser = (overrides = {}) => ({
  id: uid('user'),
  name: 'Test User',
  email: 'user@example.com',
  role: 'EMPLOYEE',
  isActive: true,
  orgUnitId: null,
  mustChangePassword: false,
  createdAt: '2026-01-05T08:00:00.000Z',
  updatedAt: '2026-01-05T08:00:00.000Z',
  ...overrides,
})

/** GET /org-units/tree nodes: { id, name, parentId, children } and nothing else. */
export const makeNode = (id, name, children = [], parentId = null) => ({ id, name, parentId, children: children.map((c) => ({ ...c, parentId: id })) })

/** An attendance session as POST /attendance/check-in, GET /attendance/me and PATCH /attendance/:id return it. */
export const makeSession = (overrides = {}) => ({
  id: uid('session'),
  userId: 'user-me',
  workDate: '2026-12-09T00:00:00.000Z', // a date column: serialized as an ISO midnight
  checkInAt: '2026-12-09T08:00:00.000Z',
  checkOutAt: '2026-12-09T16:00:00.000Z',
  autoClosed: false,
  correctedAt: null,
  orgUnitId: null, // NULL = a session of the history: the unit was never recorded
  timeZoneSnapshot: 'UTC',
  ...overrides,
})

// An Organization is born IN SETUP (no unit yet): `setupCompletedAt` is null and `setupComplete` false until its first unit exists. A fixture is complete unless a test says otherwise,
// and passing only one of the two keeps them consistent.
export const makeOrganization = (overrides = {}) => {
  const setupCompletedAt =
    'setupCompletedAt' in overrides ? overrides.setupCompletedAt : overrides.setupComplete === false ? null : '2026-01-01T00:00:00.000Z'
  const { setupComplete: _ignored, ...rest } = overrides
  return {
    id: uid('org'),
    name: 'Acme',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...rest,
    setupCompletedAt,
    setupComplete: setupCompletedAt !== null,
  }
}

export const pageOf = (items, { page = 1, limit = 20, total = items.length } = {}) => ({
  data: items,
  meta: { page, limit, total, totalPages: total === 0 ? 0 : Math.ceil(total / limit) },
})

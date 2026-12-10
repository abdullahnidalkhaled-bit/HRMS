import { makeNode, pageOf } from './fakeApi'

/**
 * Quiet defaults for the endpoints a page may call incidentally (dashboard counts, the org tree, lists): empty answers, registered as
 * FALLBACKS so a test's own handler for the same route always wins. A test that cares about a route registers it itself.
 */
export function stubShell(api) {
  api.fallback('GET', '/users', () => pageOf([]))
  api.fallback('GET', '/attendance', () => pageOf([]))
  api.fallback('GET', '/attendance/me', () => pageOf([]))
  api.fallback('GET', '/org-units/tree', () => [])
  api.fallback('GET', '/organizations', () => pageOf([]))
  return api
}

/** HQ > Sales, and a second root: the shape of GET /org-units/tree (active units only, nothing else on a node). */
export const tree = () => [
  makeNode('unit-hq', 'Head Office', [makeNode('unit-sales', 'Sales'), makeNode('unit-ops', 'Operations')]),
  makeNode('unit-lab', 'Lab'),
]

export const unitDetail = (id, name, { children = 0, users = 0, parent = null } = {}) => ({
  id,
  name,
  parentId: parent?.id ?? null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z',
  parent,
  _count: { children, users },
})

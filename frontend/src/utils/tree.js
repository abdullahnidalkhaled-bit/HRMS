// Helpers for the organization tree returned by GET /api/org-units/tree:
//   [{ id, name, parentId, children: [...] }]

/** Depth-first flat list: [{ id, name, parentId, depth, path: [names], childCount }]. */
export function flattenTree(nodes = [], depth = 0, path = []) {
  return nodes.flatMap((node) => {
    const here = [...path, node.name]
    return [
      { id: node.id, name: node.name, parentId: node.parentId, depth, path: here, childCount: node.children.length },
      ...flattenTree(node.children, depth + 1, here),
    ]
  })
}

export const countNodes = (nodes = []) => nodes.reduce((sum, node) => sum + 1 + countNodes(node.children), 0)

export function findNode(nodes = [], id) {
  for (const node of nodes) {
    if (node.id === id) return node
    const found = findNode(node.children, id)
    if (found) return found
  }
  return null
}

/** The id of a node and of every node below it. */
export function subtreeIds(node) {
  return [node.id, ...node.children.flatMap(subtreeIds)]
}

export const unitPath = (unit) => unit.path.join(' / ')

/** id -> flat entry, for showing unit names in tables. */
export const indexUnits = (flat) => new Map(flat.map((unit) => [unit.id, unit]))

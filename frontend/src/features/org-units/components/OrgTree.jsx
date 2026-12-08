import { useMemo } from 'react'
import { ChevronRight, Folder, FolderOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

/** Ids of the nodes to show for a search term: every match plus all of its ancestors (so a match stays reachable). */
export function visibleIdsFor(tree, term) {
  const needle = term.trim().toLowerCase()
  if (!needle) return null
  const visible = new Set()
  const walk = (node) => {
    const childMatch = node.children.map(walk).some(Boolean)
    const selfMatch = node.name.toLowerCase().includes(needle)
    if (selfMatch || childMatch) visible.add(node.id)
    return selfMatch || childMatch
  }
  tree.forEach(walk)
  return visible
}

function TreeNode({ node, depth, selectedId, expanded, onToggle, onSelect, visible, forceOpen }) {
  const { t } = useTranslation()
  if (visible && !visible.has(node.id)) return null

  const children = node.children.filter((child) => !visible || visible.has(child.id))
  const hasChildren = children.length > 0
  const open = hasChildren && (forceOpen || expanded.has(node.id))
  const selected = node.id === selectedId

  return (
    <li role="none">
      <div
        role="treeitem"
        aria-selected={selected}
        aria-expanded={hasChildren ? open : undefined}
        aria-level={depth + 1}
        className="group relative"
      >
        <div
          className={cn(
            'flex items-center gap-1 rounded-lg pe-2 transition-colors',
            selected ? 'bg-accent text-accent-foreground' : 'hover:bg-muted',
          )}
          style={{ paddingInlineStart: `${depth * 18 + 4}px` }}
        >
          <button
            type="button"
            onClick={() => onToggle(node.id)}
            disabled={!hasChildren}
            aria-label={open ? t('organization.collapseNode', { name: node.name }) : t('organization.expandNode', { name: node.name })}
            className={cn(
              'flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring',
              hasChildren ? 'hover:bg-background hover:text-foreground' : 'invisible',
            )}
          >
            <ChevronRight className={cn('rtl-flip size-4 transition-transform', open && 'rotate-90 rtl:-rotate-90')} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onSelect(node.id)}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-start text-sm focus-visible:outline-2 focus-visible:outline-ring"
          >
            {open ? (
              <FolderOpen className="size-4 shrink-0 text-teal" aria-hidden="true" />
            ) : (
              <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className={cn('truncate', selected && 'font-semibold')}>{node.name}</span>
            {hasChildren && <span className="ms-auto shrink-0 text-xs text-muted-foreground">{children.length}</span>}
          </button>
        </div>
      </div>
      {open && (
        <ul role="group">
          {children.map((child) => (
            <TreeNode
              key={child.id}
              node={child}
              depth={depth + 1}
              selectedId={selectedId}
              expanded={expanded}
              onToggle={onToggle}
              onSelect={onSelect}
              visible={visible}
              forceOpen={forceOpen}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

/** The organization hierarchy. `search` filters it (matches and their ancestors stay, and open automatically). */
export function OrgTree({ tree, selectedId, expanded, onToggle, onSelect, search = '' }) {
  const { t } = useTranslation()
  const visible = useMemo(() => visibleIdsFor(tree, search), [tree, search])
  const roots = tree.filter((node) => !visible || visible.has(node.id))

  if (roots.length === 0) return <p className="px-3 py-6 text-center text-sm text-muted-foreground">{t('organization.noMatches')}</p>

  return (
    <ul role="tree" aria-label={t('organization.treeLabel')} className="space-y-0.5">
      {roots.map((node) => (
        <TreeNode
          key={node.id}
          node={node}
          depth={0}
          selectedId={selectedId}
          expanded={expanded}
          onToggle={onToggle}
          onSelect={onSelect}
          visible={visible}
          forceOpen={Boolean(visible)}
        />
      ))}
    </ul>
  )
}

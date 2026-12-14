import { NavLink } from 'react-router-dom'
import { ChevronsLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Logo } from '@/components/common/Logo'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAuth } from '@/contexts/AuthContext'
import { usePermissions } from '@/hooks/usePermissions'
import { cn } from '@/lib/utils'
import { NAVIGATION, titleKeyFor } from './navigation'

function NavItem({ item, collapsed, onNavigate }) {
  const { t } = useTranslation()
  const { role } = usePermissions()
  const Icon = item.icon
  const label = t(titleKeyFor(item, role))

  const link = (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      aria-label={collapsed ? label : undefined}
      className={({ isActive }) =>
        cn(
          'group relative flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors',
          'text-sidebar-foreground hover:bg-sidebar-accent hover:text-white',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sidebar-ring',
          isActive && 'bg-sidebar-accent text-white',
          collapsed && 'justify-center px-0',
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && <span className="absolute inset-y-2 start-0 w-[3px] rounded-full bg-teal" aria-hidden="true" />}
          <Icon className={cn('size-[18px] shrink-0', isActive && 'text-teal')} aria-hidden="true" />
          {!collapsed && <span className="truncate">{label}</span>}
        </>
      )}
    </NavLink>
  )

  if (!collapsed) return link
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The navigation panel. Used twice: as the fixed desktop sidebar (collapsible) and inside the mobile drawer.
 * Items the user's role cannot open are not rendered.
 */
export function SidebarContent({ collapsed = false, onToggleCollapse, onNavigate }) {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { can, hasModule } = usePermissions()

  // an item is offered to a role that may use it AND, for an optional module's page, only while the organization has that module
  const groups = NAVIGATION.map((group) => ({
    ...group,
    items: group.items.filter((item) => (!item.ability || can(item.ability)) && (!item.module || hasModule(item.module))),
  })).filter((group) => group.items.length > 0)

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className={cn('flex h-16 shrink-0 items-center border-b border-sidebar-border px-4', collapsed && 'justify-center px-0')}>
        <Logo showName={!collapsed} className="text-white" />
      </div>

      <nav aria-label={t('nav.main')} className="scrollbar-thin flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {groups.map((group) => (
          <div key={group.groupKey} className="space-y-1">
            {!collapsed ? (
              <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-sidebar-muted rtl:tracking-normal">
                {t(group.groupKey)}
              </p>
            ) : (
              <div className="mx-3 mb-1 h-px bg-sidebar-border" aria-hidden="true" />
            )}
            {group.items.map((item) => (
              <NavItem key={item.to} item={item} collapsed={collapsed} onNavigate={onNavigate} />
            ))}
          </div>
        ))}
      </nav>

      <div className="shrink-0 space-y-2 border-t border-sidebar-border p-3">
        {user && (
          <div className={cn('flex items-center gap-3 rounded-lg p-2', collapsed && 'justify-center p-0')}>
            <UserAvatar name={user.name} seed={user.id} className="size-8" />
            {!collapsed && (
              <div className="min-w-0 leading-tight">
                <p className="truncate text-sm font-medium text-white">{user.name}</p>
                <p className="truncate text-xs text-sidebar-muted">{t(`roles.${user.role}`)}</p>
              </div>
            )}
          </div>
        )}
        {onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label={collapsed ? t('nav.expand') : t('nav.collapse')}
            aria-expanded={!collapsed}
            className={cn(
              'flex h-9 w-full items-center gap-3 rounded-lg px-3 text-xs font-medium text-sidebar-muted transition-colors',
              'hover:bg-sidebar-accent hover:text-white focus-visible:outline-2 focus-visible:outline-sidebar-ring',
              collapsed && 'justify-center px-0',
            )}
          >
            <ChevronsLeft className={cn('size-4 shrink-0 transition-transform rtl:rotate-180', collapsed && 'rotate-180 rtl:rotate-0')} aria-hidden="true" />
            {!collapsed && <span>{t('nav.collapse')}</span>}
          </button>
        )}
      </div>
    </div>
  )
}

import { useEffect, useState } from 'react'
import { Outlet, useLocation, useMatches } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { useAuth } from '@/contexts/AuthContext'
import { cn } from '@/lib/utils'
import { titleKeyFor } from './navigation'
import { SidebarContent } from './Sidebar'
import { Topbar } from './Topbar'

const STORAGE_KEY = 'hrms.sidebar.collapsed'

function readCollapsed() {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/** Keeps the browser tab title in step with the current page and language. */
function DocumentTitle() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const matches = useMatches()
  const current = [...matches].reverse().find((match) => match.handle?.titleKey)
  const title = current ? `${t(titleKeyFor(current.handle, user?.role))} · ${t('app.name')}` : t('app.name')
  useEffect(() => {
    document.title = title
  }, [title])
  return null
}

/** The application shell: sidebar (fixed + collapsible on desktop, drawer on phones/tablets), topbar, page area. */
export function AppLayout() {
  const { t } = useTranslation()
  const location = useLocation()
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [mobileOpenPath, setMobileOpenPath] = useState(null)
  const mobileOpen = mobileOpenPath === location.pathname // any navigation closes the drawer
  const setMobileOpen = (open) => setMobileOpenPath(open ? location.pathname : null)

  const toggleCollapsed = () =>
    setCollapsed((value) => {
      try {
        localStorage.setItem(STORAGE_KEY, value ? '0' : '1')
      } catch {
        /* ignore */
      }
      return !value
    })

  return (
    <div className="flex min-h-svh">
      <DocumentTitle />
      <a
        href="#main"
        className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground focus:not-sr-only focus:fixed focus:start-3 focus:top-3"
      >
        {t('common.skipToContent')}
      </a>

      <aside
        className={cn(
          'sticky top-0 hidden h-svh shrink-0 transition-[width] duration-200 lg:block',
          collapsed ? 'w-[72px]' : 'w-64',
        )}
      >
        <SidebarContent collapsed={collapsed} onToggleCollapse={toggleCollapsed} />
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="start" showCloseButton={false} className="w-72 max-w-[85vw] gap-0 border-0 p-0 sm:max-w-72">
          <SheetTitle className="sr-only">{t('nav.main')}</SheetTitle>
          <SheetDescription className="sr-only">{t('nav.mainDescription')}</SheetDescription>
          <SidebarContent onNavigate={() => setMobileOpen(false)} />
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar onOpenMenu={() => setMobileOpen(true)} />
        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-[1400px] flex-1 space-y-6 p-4 outline-none sm:p-6 lg:p-8">
          <Outlet />
        </main>
      </div>
    </div>
  )
}

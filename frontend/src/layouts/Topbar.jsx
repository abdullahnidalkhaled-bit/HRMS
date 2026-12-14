import { Link, useMatches, useNavigate } from 'react-router-dom'
import { ChevronDown, LogOut, Menu, Settings, UserCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { LanguageSwitcher } from '@/components/common/LanguageSwitcher'
import { ThemeToggle } from '@/components/common/ThemeToggle'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useAuth } from '@/contexts/AuthContext'
import { titleKeyFor } from './navigation'

function Breadcrumb() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const matches = useMatches()
  const current = [...matches].reverse().find((match) => match.handle?.titleKey)
  if (!current) return null
  const { groupKey } = current.handle
  const titleKey = titleKeyFor(current.handle, user?.role)

  return (
    <nav aria-label={t('nav.breadcrumb')} className="min-w-0">
      <ol className="flex items-center gap-2 text-sm">
        {groupKey && (
          <>
            <li className="hidden truncate text-muted-foreground sm:block">{t(groupKey)}</li>
            <li aria-hidden="true" className="hidden text-muted-foreground/60 sm:block">
              /
            </li>
          </>
        )}
        <li aria-current="page" className="truncate font-semibold text-foreground">
          {t(titleKey)}
        </li>
      </ol>
    </nav>
  )
}

export function Topbar({ onOpenMenu }) {
  const { t } = useTranslation()
  const { user, logout } = useAuth()
  const navigate = useNavigate()

  return (
    <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b bg-background/85 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/70 sm:px-6">
      <Button variant="ghost" size="icon" className="lg:hidden" onClick={onOpenMenu} aria-label={t('nav.openMenu')}>
        <Menu className="size-5" aria-hidden="true" />
      </Button>

      <Breadcrumb />

      <div className="ms-auto flex items-center gap-1">
        <LanguageSwitcher />
        <ThemeToggle />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" className="ms-1 h-10 gap-2 px-2" aria-label={t('nav.userMenu')}>
              <UserAvatar name={user?.name} seed={user?.id} className="size-8" />
              <span className="hidden max-w-32 truncate text-sm font-medium md:block">{user?.name}</span>
              <ChevronDown className="hidden size-4 text-muted-foreground md:block" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            <DropdownMenuLabel className="font-normal">
              <p className="truncate text-sm font-semibold text-foreground">{user?.name}</p>
              <p className="ltr-isolate max-w-full truncate text-xs text-muted-foreground">{user?.email}</p>
              <p className="mt-1 text-xs text-teal">{t(`roles.${user?.role}`)}</p>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link to="/profile">
                <UserCircle className="size-4" aria-hidden="true" />
                {t('nav.profile')}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link to="/settings">
                <Settings className="size-4" aria-hidden="true" />
                {t('nav.settings')}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={async () => {
                await logout()
                navigate('/login', { replace: true })
              }}
            >
              <LogOut className="rtl-flip size-4" aria-hidden="true" />
              {t('auth.signOut')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  )
}

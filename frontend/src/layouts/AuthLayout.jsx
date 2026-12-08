import { Outlet } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { LanguageSwitcher } from '@/components/common/LanguageSwitcher'
import { Logo } from '@/components/common/Logo'
import { ThemeToggle } from '@/components/common/ThemeToggle'

/** Split-screen frame for login, forgot / reset password and the forced password change. */
export function AuthLayout() {
  const { t } = useTranslation()

  return (
    <div className="grid min-h-svh lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      {/* brand panel (desktop only) */}
      <aside className="relative hidden overflow-hidden bg-sidebar text-white lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -end-24 -top-24 size-96 rounded-full bg-teal/15 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-32 -start-20 size-96 rounded-full bg-brand/20 blur-3xl"
        />
        <Logo />
        <div className="relative max-w-md space-y-5">
          <h2 className="text-balance text-3xl font-semibold leading-tight tracking-tight">{t('auth.heroTitle')}</h2>
          <p className="text-pretty text-base leading-relaxed text-sidebar-foreground">{t('auth.heroText')}</p>
          <ul className="space-y-3 pt-2 text-sm text-sidebar-foreground">
            {['heroPoint1', 'heroPoint2', 'heroPoint3'].map((key) => (
              <li key={key} className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-teal" aria-hidden="true" />
                <span>{t(`auth.${key}`)}</span>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-xs text-sidebar-muted">{t('auth.internalNotice')}</p>
      </aside>

      <div className="flex flex-col bg-background">
        <div className="flex items-center justify-between px-4 py-4 sm:px-8">
          <Logo className="text-foreground lg:invisible" nameClassName="[&_p:last-child]:text-muted-foreground" />
          <div className="flex items-center gap-1">
            <LanguageSwitcher />
            <ThemeToggle />
          </div>
        </div>
        <main className="flex flex-1 items-center justify-center px-4 pb-12 sm:px-8">
          <div className="w-full max-w-md">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  )
}

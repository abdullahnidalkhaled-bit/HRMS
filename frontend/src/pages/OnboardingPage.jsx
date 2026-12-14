import { Building2, LogOut } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/AuthContext'
import { FirstUnitForm } from '@/features/onboarding/FirstUnitForm'

/**
 * Shown to an ADMIN whose organization has no unit yet (RequireAuth keeps them here): until the first unit exists the backend refuses every other request
 * (ORGANIZATION_SETUP_REQUIRED), so the page says what is pending and offers the one step that unlocks the rest. It lives outside the application layout on purpose:
 * no navigation, no dashboard, no query that the backend would answer 403.
 */
export default function OnboardingPage() {
  const { t } = useTranslation()
  const { user, logout } = useAuth()

  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <div className="flex size-11 items-center justify-center rounded-full bg-brand/10 text-brand">
          <Building2 className="size-5" aria-hidden="true" />
        </div>
        {user.name && <p className="text-sm text-muted-foreground">{t('onboarding.welcome', { name: user.name })}</p>}
        <h1 className="text-2xl font-semibold tracking-tight">{t('onboarding.pageTitle')}</h1>
        <p className="text-sm text-muted-foreground">{t('onboarding.intro')}</p>
      </div>

      <section aria-labelledby="first-unit-title" className="space-y-4">
        <div className="space-y-1">
          <h2 id="first-unit-title" className="text-base font-semibold">
            {t('onboarding.stepTitle')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('onboarding.stepText')}</p>
        </div>
        <FirstUnitForm />
      </section>

      <Button variant="ghost" className="w-full text-muted-foreground" onClick={logout}>
        <LogOut className="rtl-flip size-4" aria-hidden="true" />
        {t('auth.signOut')}
      </Button>
    </div>
  )
}

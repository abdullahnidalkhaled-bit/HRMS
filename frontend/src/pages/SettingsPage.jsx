import { Check, LogOut, Monitor, Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { PageHeader } from '@/components/common/PageHeader'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/AuthContext'
import { useLocale } from '@/contexts/LocaleContext'
import { useTheme } from '@/contexts/ThemeContext'
import { getTokenExpiry, sessionStore } from '@/lib/session'
import { cn } from '@/lib/utils'
import { COMPANY_TIMEZONE } from '@/utils/dates'
import { formatDateTime } from '@/utils/format'

function Choice({ selected, onSelect, icon: Icon, label, lang }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      lang={lang}
      className={cn(
        'flex items-center justify-between gap-3 rounded-lg border p-3.5 text-start text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring',
        selected ? 'border-brand bg-info-soft font-semibold' : 'hover:bg-accent',
      )}
    >
      <span className="flex items-center gap-2.5">
        {Icon && <Icon className="size-4 text-muted-foreground" aria-hidden="true" />}
        {label}
      </span>
      {selected && <Check className="size-4 text-brand" aria-hidden="true" />}
    </button>
  )
}

function Section({ title, description, children }) {
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5 shadow-card">
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  )
}

/** Only settings that exist in this app and have an effect: language, theme, and read-only session information. */
export default function SettingsPage() {
  const { t } = useTranslation()
  const { lang, languages, setLanguage } = useLocale()
  const { theme, setTheme } = useTheme()
  const { logout } = useAuth()

  const expiresAt = getTokenExpiry(sessionStore.getToken() ?? '')

  return (
    <>
      <PageHeader title={t('settings.title')} description={t('settings.subtitle')} />

      <div className="grid max-w-3xl gap-6">
        <Section title={t('common.language')} description={t('settings.languageText')}>
          <div role="radiogroup" aria-label={t('common.language')} className="grid gap-3 sm:grid-cols-2">
            {languages.map((language) => (
              <Choice key={language.code} selected={language.code === lang} onSelect={() => setLanguage(language.code)} label={language.nativeName} lang={language.code} />
            ))}
          </div>
        </Section>

        <Section title={t('theme.label')} description={t('settings.themeText')}>
          <div role="radiogroup" aria-label={t('theme.label')} className="grid gap-3 sm:grid-cols-3">
            <Choice selected={theme === 'light'} onSelect={() => setTheme('light')} icon={Sun} label={t('theme.light')} />
            <Choice selected={theme === 'dark'} onSelect={() => setTheme('dark')} icon={Moon} label={t('theme.dark')} />
            <Choice selected={theme === 'system'} onSelect={() => setTheme('system')} icon={Monitor} label={t('theme.system')} />
          </div>
        </Section>

        <Section title={t('settings.sessionTitle')} description={t('settings.sessionText')}>
          <dl className="grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-muted-foreground">{t('settings.sessionExpires')}</dt>
              <dd className="mt-1 font-medium">{expiresAt ? formatDateTime(new Date(expiresAt), lang) : '—'}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('settings.timezone')}</dt>
              <dd className="ltr-isolate mt-1 font-medium">{COMPANY_TIMEZONE}</dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-3 border-t pt-4">
            <Button variant="outline" onClick={logout}>
              <LogOut className="rtl-flip size-4" aria-hidden="true" />
              {t('auth.signOut')}
            </Button>
            <p className="text-xs text-muted-foreground">{t('settings.signOutNote')}</p>
          </div>
        </Section>
      </div>
    </>
  )
}

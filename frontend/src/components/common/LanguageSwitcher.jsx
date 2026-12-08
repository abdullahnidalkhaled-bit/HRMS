import { Check, Languages } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useLocale } from '@/contexts/LocaleContext'

export function LanguageSwitcher({ variant = 'ghost', showLabel = false }) {
  const { t } = useTranslation()
  const { lang, languages, setLanguage } = useLocale()
  const current = languages.find((l) => l.code === lang)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant={variant} size={showLabel ? 'sm' : 'icon'} aria-label={t('common.language')} className="gap-2">
          <Languages className="size-4" aria-hidden="true" />
          {showLabel && <span>{current?.nativeName}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        <DropdownMenuLabel>{t('common.language')}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {languages.map((language) => (
          <DropdownMenuItem key={language.code} onSelect={() => setLanguage(language.code)} lang={language.code} className="justify-between">
            {language.nativeName}
            {language.code === lang && <Check className="size-4 text-teal" aria-hidden="true" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

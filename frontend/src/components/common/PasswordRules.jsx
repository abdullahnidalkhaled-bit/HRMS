import { Check, Circle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

// The password policy of the backend (users.schemas.js): 8-128 characters, one letter (A-Z), one digit.
const RULES = [
  { key: 'length', test: (v) => v.length >= 8 },
  { key: 'letter', test: (v) => /[A-Za-z]/.test(v) },
  { key: 'digit', test: (v) => /\d/.test(v) },
]

export function PasswordRules({ value = '', className }) {
  const { t } = useTranslation()
  return (
    <ul className={cn('grid gap-1 text-xs', className)} aria-label={t('validation.passwordRulesTitle')}>
      {RULES.map(({ key, test }) => {
        const ok = test(value)
        return (
          <li key={key} className={cn('flex items-center gap-2', ok ? 'text-success' : 'text-muted-foreground')}>
            {ok ? <Check className="size-3.5" aria-hidden="true" /> : <Circle className="size-3.5" aria-hidden="true" />}
            <span>{t(`validation.rule.${key}`)}</span>
            <span className="sr-only">{ok ? t('validation.ruleMet') : t('validation.ruleNotMet')}</span>
          </li>
        )
      })}
    </ul>
  )
}

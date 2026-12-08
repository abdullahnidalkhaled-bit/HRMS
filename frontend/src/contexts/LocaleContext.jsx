import { createContext, useCallback, useContext, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Direction } from 'radix-ui'
import { LANGUAGES, changeLanguage, directionOf } from '@/lib/i18n'

const LocaleContext = createContext(null)

/**
 * Language + text direction. The <html lang dir> attributes are applied by lib/i18n.js; this provider also tells the
 * Radix primitives (menus, selects, tabs, sheets...) which way to open and navigate with the arrow keys.
 */
export function LocaleProvider({ children }) {
  const { i18n } = useTranslation()
  const lang = i18n.resolvedLanguage ?? i18n.language ?? 'en'
  const dir = directionOf(lang)

  const setLanguage = useCallback((code) => changeLanguage(code), [])
  const value = useMemo(() => ({ lang, dir, isRTL: dir === 'rtl', setLanguage, languages: LANGUAGES }), [lang, dir, setLanguage])

  return (
    <LocaleContext.Provider value={value}>
      <Direction.Provider dir={dir}>{children}</Direction.Provider>
    </LocaleContext.Provider>
  )
}

export function useLocale() {
  const context = useContext(LocaleContext)
  if (!context) throw new Error('useLocale must be used inside <LocaleProvider>')
  return context
}

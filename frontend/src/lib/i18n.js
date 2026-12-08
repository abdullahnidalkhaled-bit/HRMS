import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@/locales/en.json'
import ar from '@/locales/ar.json'

export const LANGUAGES = [
  { code: 'en', dir: 'ltr', nativeName: 'English' },
  { code: 'ar', dir: 'rtl', nativeName: 'العربية' },
]

const STORAGE_KEY = 'hrms.lang'

export const directionOf = (lang) => LANGUAGES.find((l) => l.code === lang)?.dir ?? 'ltr'

function initialLanguage() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (LANGUAGES.some((l) => l.code === stored)) return stored
  } catch {
    /* storage unavailable */
  }
  return navigator.language?.toLowerCase().startsWith('ar') ? 'ar' : 'en'
}

/** Keeps <html lang dir> in step with the language (this is what flips the whole layout between LTR and RTL). */
export function applyDocumentLanguage(lang) {
  document.documentElement.lang = lang
  document.documentElement.dir = directionOf(lang)
}

export function changeLanguage(lang) {
  try {
    localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    /* storage unavailable */
  }
  applyDocumentLanguage(lang)
  return i18n.changeLanguage(lang)
}

i18n.use(initReactI18next).init({
  resources: { en: { translation: en }, ar: { translation: ar } },
  lng: initialLanguage(),
  fallbackLng: 'en',
  interpolation: { escapeValue: false }, // React escapes
  returnNull: false,
})

applyDocumentLanguage(i18n.language)

export default i18n

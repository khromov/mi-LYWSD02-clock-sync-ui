import { createInstance } from 'i18next'
import en from '../locales/en.json'
import zhHans from '../locales/zh-Hans.json'

export const defaultLocale = 'en'
export const locales = [
  { code: 'en', label: 'English' },
  { code: 'zh-Hans', label: '简体中文' },
]

const preferenceKey = 'lywsd02-language'
const i18n = createInstance()

i18n.init({
  lng: defaultLocale,
  fallbackLng: defaultLocale,
  supportedLngs: locales.map(({ code }) => code),
  load: 'currentOnly',
  resources: {
    en: { translation: en },
    'zh-Hans': { translation: zhHans },
  },
  initAsync: false,
  interpolation: { escapeValue: false }, // Svelte escapes interpolated text and attributes.
})

export function getTranslator(locale) {
  return i18n.getFixedT(locale)
}

export function getPreferredLocale() {
  try {
    const saved = localStorage.getItem(preferenceKey)
    if (locales.some(({ code }) => code === saved)) return saved
  } catch {
    // The browser may disable storage.
  }

  for (const language of navigator.languages) {
    if (/^en(?:-|$)/i.test(language)) return 'en'
    if (/^zh(?:-(?:Hans|CN|SG)(?:-|$)|$)/i.test(language)) return 'zh-Hans'
  }
  return defaultLocale
}

export function savePreferredLocale(locale) {
  try {
    localStorage.setItem(preferenceKey, locale)
  } catch {
    // Manual selection still works for this visit.
  }
}

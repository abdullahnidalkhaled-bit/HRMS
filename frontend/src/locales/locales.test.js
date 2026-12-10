import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import ar from './ar.json'
import en from './en.json'

// A missing translation key renders the key itself on screen. This finds every key the source uses and requires it in BOTH languages,
// and requires the two languages to have the same keys.
const SRC = path.resolve(import.meta.dirname, '..')

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === 'test' || entry.name === 'locales' ? [] : walk(path.join(dir, entry.name))
    return /\.jsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path.join(dir, entry.name)] : []
  })

const flat = (object, prefix = '') =>
  Object.entries(object).flatMap(([key, value]) => (value && typeof value === 'object' ? flat(value, `${prefix}${key}.`) : [`${prefix}${key}`]))

const has = (locale, key) => {
  const value = key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), locale)
  if (typeof value === 'string') return true
  // plural forms: common.seconds -> common.seconds_one / _other
  const parent = key.split('.').slice(0, -1).reduce((node, part) => node?.[part], locale)
  const last = key.split('.').at(-1)
  return Boolean(parent && (typeof parent[`${last}_one`] === 'string' || typeof parent[`${last}_other`] === 'string'))
}

const sections = Object.keys(en)
const KEY = new RegExp(`['"\`]((?:${sections.join('|')})\\.[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)*)['"\`]`, 'g')

// keys built at run time (`roles.${role}`, `${prefix}.title`, `errors.${code}`): listed here so they are covered too
const DYNAMIC = [
  'roles.SUPER_ADMIN',
  'roles.ADMIN',
  'roles.MANAGER',
  'roles.EMPLOYEE',
  ...['transfers', 'assignments'].flatMap((p) => ['dialogTitle', 'dialogText', 'destination', 'confirm', 'empty.title', 'empty.text'].map((k) => `${p}.${k}`)),
]

const used = new Map()
for (const file of walk(SRC)) {
  const text = fs.readFileSync(file, 'utf8')
  for (const match of text.matchAll(KEY)) {
    const key = match[1]
    if (!used.has(key)) used.set(key, path.relative(SRC, file))
  }
}
// `transfers.empty` / `assignments.empty` are prefixes (used as `${prefix}.title` and `${prefix}.text`, both listed above), not leaves
for (const prefix of ['transfers.empty', 'assignments.empty']) used.delete(prefix)
for (const key of DYNAMIC) used.set(key, '(dynamic)')

describe('translations', () => {
  test('the scan really found the keys of the source (guard against a regex that silently matches nothing)', () => {
    expect(used.size).toBeGreaterThan(300)
  })

  test.each([
    ['English', en],
    ['Arabic', ar],
  ])('every key the source uses exists in %s', (_name, locale) => {
    const missing = [...used].filter(([key]) => !has(locale, key)).map(([key, file]) => `${key}  (${file})`)
    expect(missing).toEqual([])
  })

  test('English and Arabic have the same keys (Arabic may add plural forms)', () => {
    const base = (key) => key.replace(/_(zero|one|two|few|many|other)$/, '')
    const english = new Set(flat(en).map(base))
    const arabic = new Set(flat(ar).map(base))
    expect([...english].filter((key) => !arabic.has(key))).toEqual([])
    expect([...arabic].filter((key) => !english.has(key))).toEqual([])
  })

  test('every Arabic string keeps the placeholders of its English original', () => {
    const placeholders = (text) => [...String(text).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()
    const lookup = (locale, key) => key.split('.').reduce((node, part) => node?.[part], locale)
    // plural forms (common.seconds_one...) legitimately differ: Arabic has more forms and some spell the number out
    const isPlural = (key) => /_(zero|one|two|few|many|other)$/.test(key)
    const broken = flat(en)
      .filter((key) => !isPlural(key) && typeof lookup(ar, key) === 'string')
      .filter((key) => JSON.stringify(placeholders(lookup(en, key))) !== JSON.stringify(placeholders(lookup(ar, key))))
    expect(broken).toEqual([])
  })

  test('the old "delete a unit" flow is gone: units are deactivated, never deleted', () => {
    for (const locale of [en, ar]) {
      expect(Object.keys(locale.organization).filter((key) => /delete/i.test(key))).toEqual([])
      expect(locale.organization.deactivate).toBeTruthy()
    }
    expect(en.organization.deactivateText).toMatch(/nothing is deleted/i)
  })
})

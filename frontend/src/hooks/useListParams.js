import { useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'

const toInt = (value, fallback) => {
  const n = Number.parseInt(value, 10)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/**
 * List state (page, page size, filters) kept in the URL query string: links can be shared, and the browser's back button
 * restores the previous view. `set(patch)` changes filters (and goes back to page 1 unless `page` is part of the patch).
 */
export function useListParams(filterKeys, { defaultLimit = 20 } = {}) {
  const [params, setParams] = useSearchParams()

  const page = toInt(params.get('page'), 1)
  const limit = Math.min(toInt(params.get('limit'), defaultLimit), 100) // the backend caps `limit` at 100
  const filters = Object.fromEntries(filterKeys.map((key) => [key, params.get(key) ?? '']))

  const set = useCallback(
    (patch) => {
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous)
          for (const [key, value] of Object.entries(patch)) {
            if (value === '' || value === null || value === undefined) next.delete(key)
            else next.set(key, String(value))
          }
          if (!('page' in patch)) next.delete('page')
          return next
        },
        { replace: true },
      )
    },
    [setParams],
  )

  const clear = useCallback(() => setParams({}, { replace: true }), [setParams])
  const hasFilters = filterKeys.some((key) => filters[key] !== '')

  return { page, limit, filters, set, clear, hasFilters }
}

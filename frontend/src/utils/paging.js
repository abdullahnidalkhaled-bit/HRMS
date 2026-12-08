/**
 * Reads every page of a paginated endpoint (up to `maxPages`) for summaries and charts.
 * `fetchPage(page)` must return the backend's `{ data, meta }`.
 * `truncated` is true when more rows exist than were read, so the UI can say the figure is partial instead of
 * presenting it as complete.
 */
export async function fetchAllPages(fetchPage, { maxPages = 5 } = {}) {
  const first = await fetchPage(1)
  const items = [...first.data]
  const totalPages = first.meta.totalPages
  const last = Math.min(totalPages, maxPages)

  if (last > 1) {
    const rest = await Promise.all(Array.from({ length: last - 1 }, (_, i) => fetchPage(i + 2)))
    for (const page of rest) items.push(...page.data)
  }
  return { items, total: first.meta.total, truncated: totalPages > maxPages }
}

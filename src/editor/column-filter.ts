// Client-side fuzzy row matching for the query result grid header filters. G2

/**
 * Case-insensitive substring match for a single grid cell.
 * Supports `is null` and `is not null` as special keywords for SQL NULL filtering.
 */
export function matchesCellFilter(value: string | null, query: string): boolean {
  if (query.length === 0) return true
  const trimmed = query.trim()
  if (/^is\s+null$/i.test(trimmed)) return value === null
  if (/^is\s+not\s+null$/i.test(trimmed)) return value !== null
  if (value === null) return false
  return value.toLowerCase().includes(query.toLowerCase())
}

/** Whether a grid row satisfies every active column filter (AND across columns). */
export function matchesRowFilters(
  row: readonly (string | null)[],
  queries: readonly string[],
): boolean {
  for (let i = 0; i < queries.length; i++) {
    const query = queries[i]
    if (query && !matchesCellFilter(row[i] ?? null, query)) return false
  }
  return true
}

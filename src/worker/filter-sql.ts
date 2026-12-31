// Builds safe, dialect-aware server-side fuzzy filter SQL from a base SELECT query. G2
import type { SqlDialect } from '../drivers'
import type { ColumnFilter } from '../protocol'

const QUOTES = new Set(["'", '"', '`'])
const LEADING_NOISE = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))*/
const SELECT_OR_CTE = /^(?:select|with)\b/i

/** Whether a SQL statement is a SELECT / CTE query that can be wrapped for server-side filtering. */
export function isFilterableSelect(sql: string): boolean {
  return SELECT_OR_CTE.test(sql.replace(LEADING_NOISE, ''))
}

/**
 * Removes a trailing top-level `LIMIT ... [OFFSET ...]` clause from a SELECT statement so that
 * server-side filtering searches the full table instead of only the first page of rows.
 */
export function stripTrailingLimit(sql: string): string {
  const trimmed = sql
    .trim()
    .replace(/;+\s*$/, '')
    .trim()
  let depth = 0
  let i = 0
  let lastLimitStart = -1

  while (i < trimmed.length) {
    const ch = trimmed[i] as string
    if (QUOTES.has(ch)) {
      i++
      while (i < trimmed.length) {
        if (trimmed[i] === ch && trimmed[i + 1] === ch) i += 2
        else if (trimmed[i] === ch) {
          i++
          break
        } else i++
      }
    } else if (ch === '-' && trimmed[i + 1] === '-') {
      const end = trimmed.indexOf('\n', i)
      i = end === -1 ? trimmed.length : end + 1
    } else if (ch === '/' && trimmed[i + 1] === '*') {
      const end = trimmed.indexOf('*/', i + 2)
      i = end === -1 ? trimmed.length : end + 2
    } else if (ch === '(') {
      depth++
      i++
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
      i++
    } else if (/[A-Za-z_]/.test(ch)) {
      const start = i
      while (i < trimmed.length && /[A-Za-z0-9_$]/.test(trimmed[i] as string)) i++
      const qualified = start > 0 && trimmed[start - 1] === '.'
      if (depth === 0 && !qualified && trimmed.slice(start, i).toUpperCase() === 'LIMIT') {
        lastLimitStart = start
      }
    } else {
      i++
    }
  }

  if (lastLimitStart === -1) return trimmed
  const tail = trimmed.slice(lastLimitStart)
  // Only strip if the tail is purely a LIMIT [count] [(OFFSET|, ) offset] clause.
  if (/^LIMIT\s+(?:\d+|ALL)(?:\s*(?:OFFSET\s+\d+|,\s*\d+))?\s*$/i.test(tail)) {
    return trimmed.slice(0, lastLimitStart).trimEnd()
  }
  return trimmed
}

function escapeLikePostgresOrSqlite(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_')
    .replaceAll("'", "''")
}

function escapeLikeMysql(value: string): string {
  // In MySQL/MariaDB/StarRocks single-quoted strings, backslash is an escape character, and LIKE
  // uses backslash as its default escape character too.
  return value
    .replaceAll('\\', '\\\\\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_')
    .replaceAll("'", "''")
}

function predicateFor(
  filter: ColumnFilter,
  dialect: SqlDialect,
  quoteIdent: (name: string) => string,
): string {
  const col = quoteIdent(filter.column)
  const raw = filter.value.trim()
  if (/^is\s+null$/i.test(raw)) return `${col} IS NULL`
  if (/^is\s+not\s+null$/i.test(raw)) return `${col} IS NOT NULL`

  if (dialect === 'postgres') {
    const escaped = escapeLikePostgresOrSqlite(filter.value)
    return `CAST(${col} AS TEXT) ILIKE '%${escaped}%' ESCAPE '\\'`
  }
  if (dialect === 'sqlite') {
    const escaped = escapeLikePostgresOrSqlite(filter.value.toLowerCase())
    return `LOWER(CAST(${col} AS TEXT)) LIKE '%${escaped}%' ESCAPE '\\'`
  }
  // MySQL, MariaDB and StarRocks (no ESCAPE clause: StarRocks rejects it; backslash is default).
  const escaped = escapeLikeMysql(filter.value.toLowerCase())
  return `LOWER(CAST(${col} AS CHAR)) LIKE '%${escaped}%'`
}

/** Wraps a base SELECT query with case-insensitive fuzzy predicates for every non-empty filter. */
export function buildFilteredSql(
  baseSql: string,
  filters: ColumnFilter[],
  dialect: SqlDialect,
  quoteIdent: (name: string) => string,
): string {
  const active = filters.filter((f) => f.value.length > 0)
  if (active.length === 0) return baseSql
  if (!isFilterableSelect(baseSql)) {
    throw new Error('Server-side filtering is only supported for SELECT queries.')
  }
  const inner = stripTrailingLimit(baseSql)
  const where = active.map((f) => predicateFor(f, dialect, quoteIdent)).join(' AND ')
  const alias = quoteIdent('_db_studio_filter')
  return `SELECT * FROM (${inner}) AS ${alias} WHERE ${where}`
}

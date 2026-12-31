// Detects whether a SQL statement is a single-table SELECT eligible for inline cell editing. D1

export interface TableTarget {
  schema?: string
  table: string
}

/** Strips SQL comments and replaces string literals with spaces while preserving structure. */
function maskSql(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      out += ' '
    } else if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      out += ' '
    } else if (ch === "'") {
      out += ' '
      i++
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2
        } else if (sql[i] === "'") {
          i++
          break
        } else {
          i++
        }
      }
      out += ' '
    } else {
      out += ch
      i++
    }
  }
  return out
}

/** Reads an SQL identifier (double-quoted, backtick-quoted, or bare) starting at `offset`. */
function readIdent(text: string, offset: number): { name: string; end: number } | undefined {
  let i = offset
  while (i < text.length && /\s/.test(text[i] ?? '')) i++
  const quote = text[i]
  if (quote === '"' || quote === '`') {
    let name = ''
    i++
    while (i < text.length) {
      if (text[i] === quote && text[i + 1] === quote) {
        name += quote
        i += 2
      } else if (text[i] === quote) {
        return name ? { name, end: i + 1 } : undefined
      } else {
        name += text[i]
        i++
      }
    }
    return undefined
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(i))
  if (!match) return undefined
  return { name: match[0], end: i + match[0].length }
}

/** Finds the top-level FROM keyword (depth 0, outside quotes) and checks for disqualifying clauses. */
function findTopLevelFrom(masked: string): number {
  let depth = 0
  let i = 0
  let fromPos = -1
  while (i < masked.length) {
    const ch = masked[i]
    if (ch === '"' || ch === '`') {
      const q = ch
      i++
      while (i < masked.length) {
        if (masked[i] === q && masked[i + 1] === q) i += 2
        else if (masked[i] === q) {
          i++
          break
        } else i++
      }
      continue
    }
    if (ch === '(') {
      depth++
      i++
      continue
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1)
      i++
      continue
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch ?? '')) {
      const start = i
      while (i < masked.length && /[A-Za-z0-9_$]/.test(masked[i] ?? '')) i++
      const word = masked.slice(start, i).toUpperCase()
      if (
        word === 'JOIN' ||
        word === 'UNION' ||
        word === 'INTERSECT' ||
        word === 'EXCEPT' ||
        word === 'GROUP' ||
        word === 'HAVING' ||
        word === 'DISTINCT'
      ) {
        return -1
      }
      if (word === 'FROM' && fromPos === -1) fromPos = i
      continue
    }
    i++
  }
  return fromPos
}

const CLAUSE_STARTERS = new Set(['WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'FOR'])

/**
 * Returns the single table targeted by a simple `SELECT ... FROM [schema.]table ...` query,
 * or `undefined` for joins, CTEs, subqueries, aggregations, views/compound queries, or DML.
 */
export function singleTableTarget(sql: string): TableTarget | undefined {
  const masked = maskSql(sql).trim().replace(/;+$/, '').trim()
  if (!/^SELECT\b/i.test(masked)) return undefined
  const afterFrom = findTopLevelFrom(masked)
  if (afterFrom === -1) return undefined

  const first = readIdent(masked, afterFrom)
  if (!first) return undefined
  let cursor = first.end
  while (cursor < masked.length && /\s/.test(masked[cursor] ?? '')) cursor++

  let schema: string | undefined
  let table = first.name
  if (masked[cursor] === '.') {
    const second = readIdent(masked, cursor + 1)
    if (!second) return undefined
    schema = first.name
    table = second.name
    cursor = second.end
  }

  // Skip an optional table alias (`AS t` or `t`), then verify no comma-join follows.
  while (cursor < masked.length && /\s/.test(masked[cursor] ?? '')) cursor++
  if (cursor < masked.length) {
    if (masked[cursor] === ',') return undefined
    const next = readIdent(masked, cursor)
    if (next) {
      const upper = next.name.toUpperCase()
      if (upper === 'AS') {
        const alias = readIdent(masked, next.end)
        if (!alias) return undefined
        cursor = alias.end
      } else if (!CLAUSE_STARTERS.has(upper)) {
        cursor = next.end
      }
      while (cursor < masked.length && /\s/.test(masked[cursor] ?? '')) cursor++
      if (masked[cursor] === ',') return undefined
      if (cursor < masked.length) {
        const clause = readIdent(masked, cursor)
        if (!clause || !CLAUSE_STARTERS.has(clause.name.toUpperCase())) return undefined
      }
    }
  }

  return schema === undefined ? { table } : { schema, table }
}

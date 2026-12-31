// Runs a statement through the driver interface: cursor up to the row limit, cancel, timeout, and
// the full values of the rows it returned. Q3, G1, G3
import { randomUUID } from 'node:crypto'
import type { QueryOptions, RowUpdate, Session, TableEditInfo } from '../drivers'
import { formatSize } from '../drivers'
import type { CellValue, PendingCellEdit, QueryResult, TableEditContextResult } from '../protocol'
import { hasOwnLimit } from './own-limit'
import { singleTableTarget } from './single-table'

/** A worker answer is at most 1 MiB, so no setting can ask for more rows than this. */
export const RESULT_CEILING_ROWS = 5000

/** A worker answer is at most 1 MiB; stop short of it. */
const ANSWER_BYTES = 900 * 1024

/** Text beyond this is cut; reading the full value is the full-value panel's job (G3). */
const CELL_CHARS = 300

function shorten(text: string): string {
  if (text.length <= CELL_CHARS) return text
  const cut = text.slice(0, CELL_CHARS)
  // Do not leave half of a surrogate pair at the end.
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut
}

/** Values JSON cannot carry exactly: integers beyond 2^53 become strings, binary a placeholder. */
function wireValue(value: unknown): unknown {
  if (typeof value === 'string') return shorten(value)
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Uint8Array) return `<blob ${formatSize(value.byteLength)}>`
  return value
}

/** A worker answer is at most 1 MiB, JSON quoting included, so a full value is cut to fit it. */
const CELL_ANSWER_BYTES = 1024 * 1024

/** Documents whose rows are kept at once; the frame cannot tell the worker reliably when it closes. */
const KEPT_DOCUMENTS = 16

export interface RunOptions {
  documentId: string
  rowLimit: number
  /** Ends the statement after this long; unset means no limit. */
  timeoutMs?: number
}

export interface QueryEngine {
  run(session: Session, sql: string, options: RunOptions): Promise<QueryResult>
  /** Stops the document's running query; does nothing when none runs. */
  cancel(documentId: string): Promise<void>
  cell(documentId: string, row: number, column: number): CellValue
  editContext(session: Session, sql: string, documentId: string): Promise<TableEditContextResult>
  previewUpdates(
    session: Session,
    documentId: string,
    schema: string,
    table: string,
    primaryKey: string[],
    edits: PendingCellEdit[],
  ): string
  applyUpdates(
    session: Session,
    documentId: string,
    schema: string,
    table: string,
    primaryKey: string[],
    edits: PendingCellEdit[],
  ): Promise<{ updatedRows: number }>
  release(documentId: string): void
}

/** Text of a value as the full-value panel shows it. */
function fullText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return `<blob ${formatSize(value.byteLength)}>`
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function answerBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify({ text, cut: false }))
}

/** The longest start of `text` whose JSON-quoted answer fits one worker answer. */
function cutToAnswer(text: string): CellValue {
  if (answerBytes(text) <= CELL_ANSWER_BYTES) return { text, cut: false }
  let cut = text.slice(0, CELL_ANSWER_BYTES)
  while (answerBytes(cut) > CELL_ANSWER_BYTES) {
    cut = cut.slice(0, Math.floor((cut.length * CELL_ANSWER_BYTES) / answerBytes(cut)) - 1)
  }
  // Do not leave half of a surrogate pair at the end.
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1)
  return { text: cut, cut: true }
}

interface KeptResult {
  columns: string[]
  rows: unknown[][]
}

/** Full values by document, least recently run first, for the documents run most recently. */
function createKeptValues(): {
  replace(documentId: string, kept: KeptResult): void
  get(documentId: string): KeptResult | undefined
  drop(documentId: string): void
} {
  const byDocument = new Map<string, KeptResult>()
  return {
    replace(documentId, kept) {
      byDocument.set(documentId, kept)
      for (const oldest of byDocument.keys()) {
        if (byDocument.size <= KEPT_DOCUMENTS) break
        byDocument.delete(oldest)
      }
    },
    get: (documentId) => byDocument.get(documentId),
    drop: (documentId) => void byDocument.delete(documentId),
  }
}

function readCell(kept: KeptResult | undefined, row: number, column: number): CellValue {
  if (!kept) throw new Error('The result is no longer available: run the query again.')
  const cells = kept.rows[row]
  if (!cells || column < 0 || column >= cells.length) {
    throw new Error(`No such cell: row ${row}, column ${column}`)
  }
  const text = fullText(cells[column])
  return text === null ? { text: null, cut: false } : cutToAnswer(text)
}

const BINARY_TYPE = /\b(?:bytea|blob|tinyblob|mediumblob|longblob|binary|varbinary)\b/i

function resolveEditContext(info: TableEditInfo, resultColumns: string[]): TableEditContextResult {
  if (!info.canUpdate) {
    return { reason: 'Read-only: no UPDATE permission on this table' }
  }
  if (info.primaryKey.length === 0) {
    return { reason: 'Read-only: table has no primary key' }
  }

  const counts = new Map<string, number>()
  for (const name of resultColumns) counts.set(name, (counts.get(name) ?? 0) + 1)

  const keyColumnIndices: number[] = []
  for (const pk of info.primaryKey) {
    if (counts.get(pk) !== 1) {
      return { reason: 'Read-only: include all primary key columns unambiguously to edit inline' }
    }
    keyColumnIndices.push(resultColumns.indexOf(pk))
  }

  const colMap = new Map(info.columns.map((c) => [c.name, c]))
  const readOnlyColumns: number[] = []
  for (let i = 0; i < resultColumns.length; i++) {
    const name = resultColumns[i]
    const meta = name !== undefined ? colMap.get(name) : undefined
    if (!meta || (counts.get(name ?? '') ?? 0) !== 1 || BINARY_TYPE.test(meta.type)) {
      readOnlyColumns.push(i)
    }
  }

  return {
    editable: {
      schema: info.schema,
      table: info.table,
      primaryKey: info.primaryKey,
      keyColumnIndices,
      readOnlyColumns,
    },
  }
}

function buildRowUpdates(
  kept: KeptResult | undefined,
  primaryKey: string[],
  edits: PendingCellEdit[],
): RowUpdate[] {
  if (!kept) throw new Error('The result is no longer available: run the query again.')
  if (primaryKey.length === 0) throw new Error('Cannot update rows without a primary key')
  const keyIndices = primaryKey.map((pk) => {
    const index = kept.columns.indexOf(pk)
    if (index === -1) throw new Error(`Primary key column "${pk}" is missing from the result`)
    return index
  })

  const grouped = new Map<number, Map<string, string | null>>()
  for (const edit of edits) {
    if (edit.row < 0 || edit.row >= kept.rows.length) {
      throw new Error(`No such row: ${edit.row}`)
    }
    let rowEdits = grouped.get(edit.row)
    if (!rowEdits) {
      rowEdits = new Map()
      grouped.set(edit.row, rowEdits)
    }
    rowEdits.set(edit.column, edit.value)
  }

  const updates: RowUpdate[] = []
  for (const [rowIndex, changesMap] of grouped) {
    const row = kept.rows[rowIndex]
    if (!row) continue
    const keyValues = keyIndices.map((idx) => row[idx])
    const changes = [...changesMap.entries()].map(([column, value]) => ({ column, value }))
    if (changes.length > 0) updates.push({ keyValues, changes })
  }
  return updates
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return `'${String(value).replaceAll("'", "''")}'`
}

function formatPreviewSql(
  session: Session,
  schema: string,
  table: string,
  primaryKey: string[],
  updates: RowUpdate[],
): string {
  if (updates.length === 0) return ''
  const target = `${session.quoteIdent(schema)}.${session.quoteIdent(table)}`
  const lines = ['BEGIN;']
  for (const update of updates) {
    const setPart = update.changes
      .map((c) => `${session.quoteIdent(c.column)} = ${sqlLiteral(c.value)}`)
      .join(', ')
    const wherePart = primaryKey
      .map((pk, i) => `${session.quoteIdent(pk)} = ${sqlLiteral(update.keyValues[i])}`)
      .join(' AND ')
    lines.push(`UPDATE ${target} SET ${setPart} WHERE ${wherePart};`)
  }
  lines.push('COMMIT;')
  return lines.join('\n')
}

export function createQueryEngine(): QueryEngine {
  const values = createKeptValues()
  const running = new Map<string, { session: Session; queryId: string }>()

  return {
    async run(session, sql, { documentId, rowLimit, timeoutMs }) {
      values.drop(documentId)
      const queryId = randomUUID()
      running.set(documentId, { session, queryId })
      try {
        const { result, full } = await runStatement(session, sql, rowLimit, { queryId, timeoutMs })
        values.replace(documentId, { columns: result.columns, rows: full })
        return result
      } finally {
        if (running.get(documentId)?.queryId === queryId) running.delete(documentId)
      }
    },
    async cancel(documentId) {
      const query = running.get(documentId)
      if (query) await query.session.cancel(query.queryId)
    },
    cell: (documentId, row, column) => readCell(values.get(documentId), row, column),
    async editContext(session, sql, documentId) {
      const kept = values.get(documentId)
      if (!kept || kept.columns.length === 0) return {}
      const target = singleTableTarget(sql)
      if (!target) return {}
      const info = await session.tableEditInfo(target.schema, target.table)
      if (!info) return {}
      return resolveEditContext(info, kept.columns)
    },
    previewUpdates(session, documentId, schema, table, primaryKey, edits) {
      const updates = buildRowUpdates(values.get(documentId), primaryKey, edits)
      return formatPreviewSql(session, schema, table, primaryKey, updates)
    },
    async applyUpdates(session, documentId, schema, table, primaryKey, edits) {
      const updates = buildRowUpdates(values.get(documentId), primaryKey, edits)
      return session.applyUpdates(schema, table, primaryKey, updates)
    },
    release: values.drop,
  }
}

/** Reads one row past the limit, which is how a cut-off is known without counting the table. */
async function runStatement(
  session: Session,
  sql: string,
  rowLimit: number,
  opts: QueryOptions,
): Promise<{ result: QueryResult; full: unknown[][] }> {
  const cursor = await session.query(sql, opts)
  // A statement with its own LIMIT asks for exactly what it wants, up to the ceiling.
  const limit = hasOwnLimit(sql) ? RESULT_CEILING_ROWS : rowLimit
  try {
    const fetched = await cursor.fetch(limit + 1)
    const rows: unknown[][] = []
    let bytes = 0
    for (const row of fetched.slice(0, limit)) {
      const wired = row.map(wireValue)
      bytes += Buffer.byteLength(JSON.stringify(wired)) + 1
      if (bytes > ANSWER_BYTES) break
      rows.push(wired)
    }
    const truncated = rows.length < fetched.length
    const columns = cursor.columns.map((c) => c.name)
    return {
      result: {
        columns,
        rows,
        truncated,
        ...(cursor.affectedRows === undefined ? {} : { affectedRows: cursor.affectedRows }),
      },
      full: fetched.slice(0, rows.length),
    }
  } finally {
    await cursor.close()
  }
}

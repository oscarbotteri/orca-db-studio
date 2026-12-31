// One SQLite session, run in a worker_threads thread because node:sqlite is synchronous.
// Loaded by Node directly, not by Orca's loader: erasable TypeScript only, type-only imports.
import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs'
import type { SQLInputValue, StatementSync } from 'node:sqlite'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import type { ColumnMeta, Row } from '../common/driver.ts'
import type {
  ColumnTree,
  RowUpdate,
  SchemaNode,
  SchemaTree,
  TableColumns,
  TableEditInfo,
} from '../common/schema.ts'

export interface ThreadOps {
  open: { input: Record<string, never>; output: null }
  listObjects: { input: Record<string, never>; output: SchemaTree }
  listColumns: { input: Record<string, never>; output: ColumnTree }
  tableEditInfo: {
    input: { schema: string | undefined; table: string }
    output: TableEditInfo | null
  }
  applyUpdates: {
    input: { schema: string; table: string; primaryKey: string[]; updates: RowUpdate[] }
    output: { updatedRows: number }
  }
  query: {
    input: { sql: string }
    output: {
      cursorId: number | undefined
      columns: ColumnMeta[]
      affectedRows: number | undefined
    }
  }
  fetch: { input: { cursorId: number; count: number }; output: Row[] }
  closeCursor: { input: { cursorId: number }; output: null }
}

export type ThreadOp = keyof ThreadOps

export interface ThreadRequest {
  id: number
  op: ThreadOp
  input: unknown
}

export type ThreadReply =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; message: string }

const HEADER = 'SQLite format 3\0'

const path: string = workerData.path
const cursors = new Map<number, Iterator<unknown>>()
let nextCursorId = 1
let db: DatabaseSync | undefined

function checkFile(file: string): void {
  let size: number
  try {
    const stat = statSync(file)
    if (!stat.isFile()) throw new Error(`${file} is not a file`)
    size = stat.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`No file at ${file}`)
    throw error
  }
  if (size === 0) return
  const header = Buffer.alloc(HEADER.length)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, header, 0, HEADER.length, 0)
  } finally {
    closeSync(fd)
  }
  if (header.toString('latin1') !== HEADER) throw new Error(`${file} is not a SQLite database`)
}

function database(): DatabaseSync {
  if (!db) {
    checkFile(path)
    db = new DatabaseSync(path)
  }
  return db
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function listObjects(): SchemaTree {
  const schemas: SchemaNode[] = []
  for (const { name } of database().prepare('PRAGMA database_list').all()) {
    const schema = String(name)
    const rows = database()
      .prepare(
        `SELECT name, type FROM ${quoteIdent(schema)}.sqlite_schema
         WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all()
    schemas.push({
      name: schema,
      objects: rows.map((row) => ({
        name: String(row.name),
        kind: row.type === 'view' ? 'view' : 'table',
      })),
    })
  }
  return { schemas }
}

function columnsOf(schema: string, table: string): string[] | undefined {
  try {
    return database()
      .prepare('SELECT name FROM pragma_table_info(?, ?) ORDER BY cid')
      .all(table, schema)
      .map((row) => String(row.name))
  } catch {
    // A view over a dropped table fails here; it would take every other table's columns with it.
    return undefined
  }
}

function listColumns(): ColumnTree {
  const tables: TableColumns[] = []
  for (const { name } of database().prepare('PRAGMA database_list').all()) {
    const schema = String(name)
    const objects = database()
      .prepare(
        `SELECT name FROM ${quoteIdent(schema)}.sqlite_schema
         WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all()
    for (const { name: table } of objects) {
      const columns = columnsOf(schema, String(table))
      if (columns?.length) tables.push({ schema, name: String(table), columns })
    }
  }
  return { defaultSchema: 'main', tables }
}

function isWritableFile(file: string): boolean {
  try {
    accessSync(file, constants.W_OK)
    return true
  } catch {
    return false
  }
}

function tableEditInfo(schema: string | undefined, table: string): TableEditInfo | null {
  const targetSchema = schema || 'main'
  const schemas = database()
    .prepare('PRAGMA database_list')
    .all()
    .map((r) => String(r.name))
  if (!schemas.includes(targetSchema)) return null

  const found = database()
    .prepare(
      `SELECT name FROM ${quoteIdent(targetSchema)}.sqlite_schema
        WHERE type = 'table' AND name = ?`,
    )
    .get(table)
  if (!found) return null

  const pragmaRows = database()
    .prepare(`PRAGMA ${quoteIdent(targetSchema)}.table_info(${quoteIdent(table)})`)
    .all()
  const primaryKey = pragmaRows
    .filter((r) => Number(r.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((r) => String(r.name))

  return {
    schema: targetSchema,
    table,
    primaryKey,
    canUpdate: isWritableFile(path),
    columns: pragmaRows.map((r) => ({
      name: String(r.name),
      type: String(r.type ?? ''),
      nullable: Number(r.notnull) === 0,
    })),
  }
}

function toSqlParam(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Uint8Array
  ) {
    return value
  }
  if (typeof value === 'boolean') return value ? 1 : 0
  return String(value)
}

function applyUpdates(
  schema: string,
  table: string,
  primaryKey: string[],
  updates: RowUpdate[],
): { updatedRows: number } {
  if (updates.length === 0) return { updatedRows: 0 }
  if (primaryKey.length === 0) throw new Error('Cannot update rows without a primary key')
  const conn = database()
  const target = `${quoteIdent(schema)}.${quoteIdent(table)}`
  conn.exec('BEGIN')
  try {
    let updatedRows = 0
    for (const update of updates) {
      if (update.changes.length === 0) continue
      if (update.keyValues.length !== primaryKey.length) {
        throw new Error('Primary key value count mismatch')
      }
      const params: SQLInputValue[] = []
      const setClauses = update.changes.map((c) => {
        params.push(toSqlParam(c.value))
        return `${quoteIdent(c.column)} = ?`
      })
      const whereClauses = primaryKey.map((pk, i) => {
        const val = update.keyValues[i]
        if (val === null || val === undefined) {
          throw new Error(`Primary key column "${pk}" is NULL`)
        }
        params.push(toSqlParam(val))
        return `${quoteIdent(pk)} = ?`
      })
      const sql = `UPDATE ${target} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}`
      const { changes } = conn.prepare(sql).run(...params)
      if (Number(changes) !== 1) {
        throw new Error(
          `Expected to update 1 row in ${target}, matched ${Number(changes)}; changes rolled back`,
        )
      }
      updatedRows += 1
    }
    conn.exec('COMMIT')
    return { updatedRows }
  } catch (error) {
    try {
      conn.exec('ROLLBACK')
    } catch {
      // Ignore rollback error if transaction already ended.
    }
    throw error
  }
}

function query(sql: string): ThreadOps['query']['output'] {
  const statement: StatementSync = database().prepare(sql)
  const columns = statement.columns().map((c) => ({ name: c.name, type: c.type ?? '' }))
  if (columns.length === 0) {
    const { changes } = statement.run()
    return { cursorId: undefined, columns, affectedRows: Number(changes) }
  }
  statement.setReturnArrays(true)
  // Integers beyond 2^53 would lose digits as numbers: they stay bigint, the rest narrow in fetch.
  statement.setReadBigInts(true)
  const cursorId = nextCursorId++
  cursors.set(cursorId, statement.iterate())
  return { cursorId, columns, affectedRows: undefined }
}

function narrow(value: unknown): unknown {
  const safe =
    typeof value === 'bigint' &&
    value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  return safe ? Number(value) : value
}

function fetch(cursorId: number, count: number): Row[] {
  const cursor = cursors.get(cursorId)
  if (!cursor) return []
  const rows: Row[] = []
  while (rows.length < count) {
    const next = cursor.next()
    if (next.done) {
      cursors.delete(cursorId)
      break
    }
    rows.push((next.value as Row).map(narrow))
  }
  return rows
}

function closeCursor(cursorId: number): null {
  cursors.get(cursorId)?.return?.()
  cursors.delete(cursorId)
  return null
}

function handle(op: ThreadOp, input: unknown): unknown {
  switch (op) {
    case 'open':
      database()
      return null
    case 'listObjects':
      return listObjects()
    case 'listColumns':
      return listColumns()
    case 'tableEditInfo': {
      const { schema, table } = input as ThreadOps['tableEditInfo']['input']
      return tableEditInfo(schema, table)
    }
    case 'applyUpdates': {
      const { schema, table, primaryKey, updates } = input as ThreadOps['applyUpdates']['input']
      return applyUpdates(schema, table, primaryKey, updates)
    }
    case 'query':
      return query((input as ThreadOps['query']['input']).sql)
    case 'fetch': {
      const { cursorId, count } = input as ThreadOps['fetch']['input']
      return fetch(cursorId, count)
    }
    case 'closeCursor':
      return closeCursor((input as ThreadOps['closeCursor']['input']).cursorId)
  }
}

parentPort?.on('message', ({ id, op, input }: ThreadRequest) => {
  let reply: ThreadReply
  try {
    reply = { id, ok: true, value: handle(op, input) }
  } catch (error) {
    reply = { id, ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  parentPort?.postMessage(reply)
})

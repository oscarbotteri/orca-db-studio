// Driver, Session and Cursor interfaces. Code outside src/drivers never branches on engine.
import type { ConnectionConfig, SqlDialect } from './config'
import type { ColumnTree, RowUpdate, SchemaTree, TableEditInfo } from './schema'

export interface Driver {
  connect(config: ConnectionConfig, secret: string | undefined): Promise<Session>
}

export interface QueryOptions {
  queryId: string
  /** The server ends the statement after this long; unset means no limit. */
  timeoutMs?: number
}

export interface ColumnMeta {
  name: string
  type: string
}

export type Row = unknown[]

export interface Session {
  readonly dialect: SqlDialect
  listObjects(): Promise<SchemaTree>
  listColumns(): Promise<ColumnTree>
  /** Returns table primary-key and UPDATE privilege metadata, or null for non-tables/views. */
  tableEditInfo(schema: string | undefined, table: string): Promise<TableEditInfo | null>
  /** Applies row updates inside a transaction when supported, verifying 1 matched row per update. */
  applyUpdates(
    schema: string,
    table: string,
    primaryKey: string[],
    updates: RowUpdate[],
  ): Promise<{ updatedRows: number }>
  query(sql: string, opts: QueryOptions): Promise<QueryCursor>
  cancel(queryId: string): Promise<void>
  quoteIdent(name: string): string
  close(): Promise<void>
}

export interface QueryCursor {
  /** Empty for statements without rows. */
  columns: ColumnMeta[]
  affectedRows: number | undefined
  /** An empty array means the cursor is done. */
  fetch(count: number): Promise<Row[]>
  close(): Promise<void>
}

// MySQL/MariaDB driver: mysql2's callback API, which hands rows over as they arrive (the promise
// API buffers whole results). Cancel runs KILL QUERY from a second connection; a timeout is the
// server's own limit, so the server ends the query itself.
import type { ConnectionOptions, FieldPacket } from 'mysql2'
import type { ConnectionConfig, MysqlConfig } from '../common/config'
import type { ColumnMeta, Driver, QueryCursor, QueryOptions, Row, Session } from '../common/driver'
import {
  type ColumnRow,
  type ColumnTree,
  groupColumns,
  type RowUpdate,
  type SchemaTree,
  type TableEditInfo,
} from '../common/schema'
import { formatSize } from '../common/utils'

type MysqlModule = typeof import('../../../vendor/mysql2.js')
type MysqlConnection = ReturnType<MysqlModule['mysql']['createConnection']>

/** Rows held back from the socket before it is paused, so a large result never piles up in memory. */
const QUEUE_LIMIT = 1000
/** ER_QUERY_INTERRUPTED: what the killed statement fails with. */
const ER_QUERY_INTERRUPTED = 1317
/** ER_UNKNOWN_SYSTEM_VARIABLE: StarRocks and older MySQL-compatible engines lack max_execution_time. */
const ER_UNKNOWN_SYSTEM_VARIABLE = 1193
const SYSTEM_SCHEMAS = ['information_schema', 'mysql', 'performance_schema', 'sys']

function callbackQuery<T>(
  connection: MysqlConnection,
  sql: string,
  params?: unknown[],
): Promise<T> {
  return new Promise((resolve, reject) => {
    const handler = (error: Error | null, result: unknown) => {
      if (error) reject(error)
      else resolve(result as T)
    }
    if (params !== undefined) connection.query(sql, params, handler)
    else connection.query(sql, handler)
  })
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Parses `SHOW GRANTS` lines from MySQL, MariaDB and StarRocks to check UPDATE permission. */
function grantsAllowUpdate(
  rows: Record<string, unknown>[],
  schema: string,
  table: string,
): boolean {
  const s = escapeRegExp(schema)
  const t = escapeRegExp(table)
  const scopePatterns = [
    /\bON\s+\*\.\*/i,
    /\bON\s+ALL\s+DATABASES\b/i,
    new RegExp(`\\bON\\s+[\`"]?${s}[\`"]?\\.\\*`, 'i'),
    new RegExp(`\\bON\\s+[\`"]?${s}[\`"]?\\.[\`"]?${t}[\`"]?(?:\\s|$|,)`, 'i'),
    new RegExp(`\\bON\\s+(?:ALL\\s+TABLES\\s+IN\\s+)?DATABASE\\s+[\`"]?${s}[\`"]?(?:\\s|$|,)`, 'i'),
    new RegExp(`\\bON\\s+TABLE\\s+[\`"]?${s}[\`"]?\\.[\`"]?${t}[\`"]?(?:\\s|$|,)`, 'i'),
  ]
  for (const row of rows) {
    const grant =
      typeof row.Grants === 'string'
        ? row.Grants
        : Object.values(row).find((v): v is string => typeof v === 'string')
    if (!grant) continue
    // StarRocks built-in admin roles (`GRANT 'root' TO ...` / `GRANT 'db_admin' TO ...`).
    if (/\bGRANT\s+['`"]?(?:root|db_admin)['`"]?\s+TO\b/i.test(grant)) return true
    const head = grant.split(/\bON\b/i)[0] ?? ''
    const hasPriv = /\b(?:ALL(?:\s+PRIVILEGES)?|UPDATE)\b/i.test(head)
    if (hasPriv && scopePatterns.some((pattern) => pattern.test(grant))) return true
  }
  return false
}

function connectTo(
  mysql: MysqlModule['mysql'],
  options: ConnectionOptions,
): Promise<MysqlConnection> {
  return new Promise((resolve, reject) => {
    const connection = mysql.createConnection(options)
    // An idle connection dropped by the server must not crash the worker; the next call reports it.
    connection.on('error', () => undefined)
    connection.connect((error: Error | null) => {
      if (error) reject(error)
      else resolve(connection)
    })
  })
}

function endQuietly(connection: MysqlConnection): Promise<void> {
  return new Promise((resolve) => connection.end(() => resolve()))
}

function failureOf(error: Error & { errno?: number }): Error {
  return error.errno === ER_QUERY_INTERRUPTED
    ? new Error('Query cancelled', { cause: error })
    : error
}

interface ResultHeader {
  affectedRows?: number
}

/** What a statement is doing on the server: the rows that arrived, or why it ended. */
interface Statement {
  columns: ColumnMeta[]
  affectedRows: number | undefined
  queue: Row[]
  settled: boolean
  failure: Error | undefined
  /** Set once the caller no longer wants rows; they are dropped as they arrive. */
  discarding: boolean
  /** Called when something above changes. */
  changed: (() => void) | undefined
}

/** Starts the statement and resolves once the server has described its result (or failed). */
function startStatement(
  mysql: MysqlModule['mysql'],
  connection: MysqlConnection,
  sql: string,
  onSettled: () => void,
): Promise<Statement> {
  const state: Statement = {
    columns: [],
    affectedRows: undefined,
    queue: [],
    settled: false,
    failure: undefined,
    discarding: false,
    changed: undefined,
  }
  const typeNames = new Map(Object.entries(mysql.Types).map(([name, code]) => [code, name]))
  const timestamps: boolean[] = []
  const notify = () => state.changed?.()

  function convert(values: unknown[]): Row {
    return values.map((value, i) => {
      if (Buffer.isBuffer(value)) return `<blob ${formatSize(value.length)}>`
      // The other engines write a date and a time as one ISO string.
      if (timestamps[i] && typeof value === 'string') return value.replace(' ', 'T')
      return value
    })
  }

  return new Promise((resolve, reject) => {
    const query = connection.query({ sql, rowsAsArray: true })
    query.on('fields', (fields: FieldPacket[] | undefined) => {
      state.columns = (fields ?? []).map((field) => ({
        name: field.name,
        type: (typeNames.get(field.columnType) ?? String(field.columnType)).toLowerCase(),
      }))
      for (const [i, field] of (fields ?? []).entries()) {
        timestamps[i] =
          field.columnType === mysql.Types.DATETIME || field.columnType === mysql.Types.TIMESTAMP
      }
      resolve(state)
    })
    query.on('result', (row: unknown[] | ResultHeader) => {
      if (state.discarding) return
      if (Array.isArray(row)) {
        state.queue.push(convert(row))
        if (state.queue.length >= QUEUE_LIMIT) connection.pause()
      } else {
        state.affectedRows = row.affectedRows ?? 0
      }
      notify()
    })
    query.on('error', (error: Error) => {
      state.failure = failureOf(error)
      state.settled = true
      onSettled()
      reject(state.failure)
      notify()
    })
    query.on('end', () => {
      state.settled = true
      onSettled()
      notify()
    })
  })
}

/** Lets the socket deliver more, then waits until the statement has news. */
function waitForChange(connection: MysqlConnection, statement: Statement): Promise<void> {
  connection.resume()
  return new Promise((resolve) => {
    statement.changed = resolve
  })
}

class MysqlSession implements Session {
  readonly dialect: 'mysql' | 'mariadb'

  #connection: MysqlConnection
  #timeoutMs = 0
  #timeoutMode: 'default' | 'query_timeout' | 'unsupported' = 'default'
  /** The query whose statement is on the server, which cancel may stop. */
  #running: string | undefined

  constructor(
    private readonly mysql: MysqlModule['mysql'],
    private readonly options: ConnectionOptions,
    connection: MysqlConnection,
    dialect: 'mysql' | 'mariadb',
  ) {
    this.#connection = connection
    this.dialect = dialect
  }

  async listObjects(): Promise<SchemaTree> {
    const rows = await callbackQuery<{ db: string; name: string | null; kind: string | null }[]>(
      this.#connection,
      `SELECT s.schema_name AS db, t.table_name AS name, t.table_type AS kind
         FROM information_schema.schemata s
         LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name
        WHERE s.schema_name NOT IN (${SYSTEM_SCHEMAS.map((name) => `'${name}'`).join(', ')})
        ORDER BY s.schema_name, BINARY t.table_name`,
    )
    const schemas = new Map<string, SchemaTree['schemas'][number]>()
    for (const row of rows) {
      let node = schemas.get(row.db)
      if (!node) {
        node = { name: row.db, objects: [] }
        schemas.set(row.db, node)
      }
      if (row.name)
        node.objects.push({ name: row.name, kind: row.kind === 'VIEW' ? 'view' : 'table' })
    }
    return { schemas: [...schemas.values()] }
  }

  async listColumns(): Promise<ColumnTree> {
    const rows = await callbackQuery<ColumnRow[]>(
      this.#connection,
      `SELECT c.table_schema AS \`schema\`, c.table_name AS name, c.column_name AS \`column\`
         FROM information_schema.columns c
        WHERE c.table_schema NOT IN (${SYSTEM_SCHEMAS.map((name) => `'${name}'`).join(', ')})
        ORDER BY c.table_schema, BINARY c.table_name, c.ordinal_position`,
    )
    // Null when the connection has no default database; nothing then completes unqualified.
    const [current] = await callbackQuery<{ schema: string | null }[]>(
      this.#connection,
      'SELECT DATABASE() AS `schema`',
    )
    return { defaultSchema: current?.schema ?? '', tables: groupColumns(rows) }
  }

  async tableEditInfo(schema: string | undefined, table: string): Promise<TableEditInfo | null> {
    let targetSchema = schema
    if (!targetSchema) {
      const [current] = await callbackQuery<{ db: string | null }[]>(
        this.#connection,
        'SELECT DATABASE() AS db',
      )
      targetSchema = current?.db ?? undefined
    }
    if (!targetSchema) return null

    const tables = await callbackQuery<{ schema: string; table: string; type: string }[]>(
      this.#connection,
      `SELECT table_schema AS \`schema\`, table_name AS \`table\`, table_type AS \`type\`
         FROM information_schema.tables
        WHERE table_schema = ? AND table_name = ?`,
      [targetSchema, table],
    )
    const found = tables[0]
    if (found?.type !== 'BASE TABLE') return null

    const columns = await callbackQuery<
      { name: string; type: string; nullable: string; columnKey: string | null }[]
    >(
      this.#connection,
      `SELECT column_name AS name, data_type AS type, is_nullable AS nullable,
              column_key AS columnKey
         FROM information_schema.columns
        WHERE table_schema = ? AND table_name = ?
        ORDER BY ordinal_position`,
      [found.schema, found.table],
    )

    let primaryKey: string[] = []
    try {
      const pkRows = await callbackQuery<{ col: string }[]>(
        this.#connection,
        `SELECT column_name AS col
           FROM information_schema.key_column_usage
          WHERE table_schema = ? AND table_name = ? AND constraint_name = 'PRIMARY'
          ORDER BY ordinal_position`,
        [found.schema, found.table],
      )
      primaryKey = pkRows.map((r) => r.col)
    } catch {
      // StarRocks and some MySQL-compatible engines may not expose key_column_usage.
    }
    if (primaryKey.length === 0) {
      primaryKey = columns.filter((c) => c.columnKey === 'PRI').map((c) => c.name)
    }

    let canUpdate = true
    try {
      const grantRows = await callbackQuery<Record<string, unknown>[]>(
        this.#connection,
        'SHOW GRANTS',
      )
      if (grantRows.length > 0) {
        canUpdate = grantsAllowUpdate(grantRows, found.schema, found.table)
      }
    } catch {
      // If the server restricts SHOW GRANTS, let the database enforce privileges on UPDATE.
    }

    return {
      schema: found.schema,
      table: found.table,
      primaryKey,
      canUpdate,
      columns: columns.map((c) => ({
        name: c.name,
        type: c.type,
        nullable: c.nullable.toUpperCase() === 'YES',
      })),
    }
  }

  async applyUpdates(
    schema: string,
    table: string,
    primaryKey: string[],
    updates: RowUpdate[],
  ): Promise<{ updatedRows: number }> {
    if (updates.length === 0) return { updatedRows: 0 }
    if (primaryKey.length === 0) throw new Error('Cannot update rows without a primary key')
    const target = `${this.quoteIdent(schema)}.${this.quoteIdent(table)}`

    let inTransaction = false
    try {
      await callbackQuery(this.#connection, 'BEGIN')
      inTransaction = true
    } catch {
      // Engines like StarRocks do not support multi-statement BEGIN/COMMIT for DML.
    }

    try {
      let updatedRows = 0
      for (const update of updates) {
        if (update.changes.length === 0) continue
        if (update.keyValues.length !== primaryKey.length) {
          throw new Error('Primary key value count mismatch')
        }
        const params: unknown[] = []
        const setClauses = update.changes.map((c) => {
          params.push(c.value)
          return `${this.quoteIdent(c.column)} = ?`
        })
        const whereClauses = primaryKey.map((pk, i) => {
          const val = update.keyValues[i]
          if (val === null || val === undefined) {
            throw new Error(`Primary key column "${pk}" is NULL`)
          }
          params.push(val)
          return `${this.quoteIdent(pk)} = ?`
        })
        const sql = `UPDATE ${target} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}`
        const res = await callbackQuery<{ affectedRows?: number }>(this.#connection, sql, params)
        if (inTransaction && res.affectedRows !== 1) {
          throw new Error(
            `Expected to update 1 row in ${target}, matched ${res.affectedRows ?? 0}; changes rolled back`,
          )
        }
        updatedRows += 1
      }
      if (inTransaction) await callbackQuery(this.#connection, 'COMMIT')
      return { updatedRows }
    } catch (error) {
      if (inTransaction) await callbackQuery(this.#connection, 'ROLLBACK').catch(() => undefined)
      throw error
    }
  }

  async #setTimeout(requested: number): Promise<void> {
    if (this.#timeoutMode === 'unsupported') return
    // Whole milliseconds; anything unusable means no timeout.
    const timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : 0
    if (timeoutMs === this.#timeoutMs) return
    if (this.#timeoutMode === 'query_timeout') {
      if (timeoutMs > 0) {
        await callbackQuery(
          this.#connection,
          `SET SESSION query_timeout = ${Math.max(1, Math.ceil(timeoutMs / 1000))}`,
        )
      }
      this.#timeoutMs = timeoutMs
      return
    }
    // MySQL counts milliseconds and limits SELECT only; MariaDB counts seconds and limits any statement.
    const setting =
      this.dialect === 'mariadb'
        ? `max_statement_time = ${timeoutMs / 1000}`
        : `max_execution_time = ${timeoutMs}`
    try {
      await callbackQuery(this.#connection, `SET SESSION ${setting}`)
      this.#timeoutMs = timeoutMs
    } catch (error) {
      if ((error as { errno?: number }).errno !== ER_UNKNOWN_SYSTEM_VARIABLE) throw error
      // MySQL-compatible engines like StarRocks use `query_timeout` (seconds) instead.
      try {
        if (timeoutMs > 0) {
          await callbackQuery(
            this.#connection,
            `SET SESSION query_timeout = ${Math.max(1, Math.ceil(timeoutMs / 1000))}`,
          )
        }
        this.#timeoutMode = 'query_timeout'
        this.#timeoutMs = timeoutMs
      } catch (fallbackError) {
        if ((fallbackError as { errno?: number }).errno !== ER_UNKNOWN_SYSTEM_VARIABLE) {
          throw fallbackError
        }
        this.#timeoutMode = 'unsupported'
      }
    }
  }

  async query(sql: string, opts: QueryOptions): Promise<QueryCursor> {
    await this.#setTimeout(opts.timeoutMs ?? 0)
    const connection = this.#connection
    this.#running = opts.queryId
    const statement = await startStatement(this.mysql, connection, sql, () => {
      if (this.#running === opts.queryId) this.#running = undefined
    })
    const kill = () => this.#killQuery()

    return {
      columns: statement.columns,
      affectedRows: statement.columns.length === 0 ? (statement.affectedRows ?? 0) : undefined,
      async fetch(count: number): Promise<Row[]> {
        while (!statement.failure && statement.queue.length < count && !statement.settled) {
          await waitForChange(connection, statement)
        }
        if (statement.failure) throw statement.failure
        const rows = statement.queue.splice(0, count)
        if (statement.queue.length < QUEUE_LIMIT) connection.resume()
        return rows
      },
      async close() {
        statement.discarding = true
        statement.queue.length = 0
        // The connection is busy until the server has sent the rest, so stop the statement first.
        if (!statement.settled) await kill().catch(() => undefined)
        while (!statement.settled) {
          await waitForChange(connection, statement)
        }
      },
    }
  }

  async #killQuery(): Promise<void> {
    const killer = await connectTo(this.mysql, this.options)
    try {
      await callbackQuery(killer, `KILL QUERY ${this.#connection.threadId}`)
    } finally {
      await endQuietly(killer)
    }
  }

  async cancel(queryId: string): Promise<void> {
    if (this.#running !== queryId) return
    await this.#killQuery()
  }

  quoteIdent(name: string): string {
    return `\`${name.replaceAll('`', '``')}\``
  }

  async close(): Promise<void> {
    await endQuietly(this.#connection)
  }
}

/** Always utf8mb4: the server converts to it, so no other character set needs decoding in the bundle. */
function connectionOptions(config: MysqlConfig, secret: string | undefined): ConnectionOptions {
  return {
    host: config.host,
    port: config.port,
    database: config.database || undefined,
    user: config.user,
    password: secret,
    charset: 'UTF8MB4_UNICODE_CI',
    multipleStatements: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    jsonStrings: true,
  }
}

export const mysqlDriver: Driver = {
  async connect(config: ConnectionConfig, secret: string | undefined): Promise<Session> {
    if (config.engine !== 'mysql') throw new Error(`Not a MySQL connection: ${config.engine}`)
    const { mysql } = await import('../../../vendor/mysql2.js')
    const options = connectionOptions(config, secret)
    const connection = await connectTo(mysql, options)
    try {
      const rows = await callbackQuery<{ version: string }[]>(
        connection,
        'SELECT VERSION() AS version',
      )
      return new MysqlSession(
        mysql,
        options,
        connection,
        /mariadb/i.test(rows[0]?.version ?? '') ? 'mariadb' : 'mysql',
      )
    } catch (error) {
      await endQuietly(connection)
      throw error
    }
  },
}

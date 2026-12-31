// Seam A: the driver contract, written once against the driver interface and run on every engine.
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Row, Session } from '../../src/drivers'
import { buildFilteredSql } from '../../src/worker/filter-sql'

export interface ContractTarget {
  /** A session on an empty database. */
  open(): Promise<Session>
  /** The schema that unqualified tables land in, read after `open()`. */
  schema: string | (() => string)
  /** A statement that runs for several seconds before its first row, and that a cancel makes fail. */
  slowQuery: string
}

async function run(session: Session, sql: string): Promise<Row[]> {
  const cursor = await session.query(sql, { queryId: crypto.randomUUID() })
  try {
    return await cursor.fetch(1000)
  } finally {
    await cursor.close()
  }
}

export function driverContract(name: string, target: ContractTarget): void {
  describe(`${name} driver contract`, () => {
    let session: Session

    beforeEach(async () => {
      session = await target.open()
      await run(session, 'CREATE TABLE items (id INTEGER PRIMARY KEY, name VARCHAR(50))')
      await run(session, 'CREATE VIEW item_names AS SELECT name FROM items')
    })

    afterEach(async () => {
      await session.close()
    })

    test('lists tables and views by schema', async () => {
      const tree = await session.listObjects()
      const name = typeof target.schema === 'function' ? target.schema() : target.schema
      const schema = tree.schemas.find((s) => s.name === name)
      expect(schema?.objects).toEqual([
        { name: 'item_names', kind: 'view' },
        { name: 'items', kind: 'table' },
      ])
    })

    test('lists the columns of every table and view, in table order', async () => {
      const name = typeof target.schema === 'function' ? target.schema() : target.schema
      const tree = await session.listColumns()
      expect(tree.defaultSchema).toBe(name)
      expect(tree.tables.filter((t) => t.schema === name)).toEqual([
        { schema: name, name: 'item_names', columns: ['name'] },
        { schema: name, name: 'items', columns: ['id', 'name'] },
      ])
    })

    test('reports affected rows for a statement without rows', async () => {
      const cursor = await session.query("INSERT INTO items (id, name) VALUES (1, 'a'), (2, 'b')", {
        queryId: 'insert',
      })
      expect(cursor.columns).toEqual([])
      expect(cursor.affectedRows).toBe(2)
      expect(await cursor.fetch(10)).toEqual([])
      await cursor.close()
    })

    test('fetches rows in batches until the cursor is done', async () => {
      await run(session, "INSERT INTO items (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')")
      const cursor = await session.query('SELECT id, name, id FROM items ORDER BY id', {
        queryId: 'select',
      })
      expect(cursor.columns.map((c) => c.name)).toEqual(['id', 'name', 'id'])
      expect(cursor.affectedRows).toBeUndefined()
      expect(await cursor.fetch(2)).toEqual([
        [1, 'a', 1],
        [2, 'b', 2],
      ])
      expect(await cursor.fetch(2)).toEqual([[3, 'c', 3]])
      expect(await cursor.fetch(2)).toEqual([])
      await cursor.close()
    })

    test('quotes identifiers so they can be used in SQL', async () => {
      const table = session.quoteIdent('odd "name"')
      await run(session, `CREATE TABLE ${table} (id INTEGER)`)
      await run(session, `INSERT INTO ${table} (id) VALUES (7)`)
      expect(await run(session, `SELECT id FROM ${table}`)).toEqual([[7]])
    })

    test('cancel stops a running query and the session keeps working', async () => {
      // Caught at once, and from query() too: a server may only answer once the statement is done.
      const failure = session
        .query(target.slowQuery, { queryId: 'slow' })
        .then((cursor) => cursor.fetch(1))
        .then(
          () => undefined,
          (error: Error) => error,
        )
      await new Promise((resolve) => setTimeout(resolve, 100))
      await session.cancel('slow')
      expect((await failure)?.message).toMatch(/cancel/i)
      // Not compared to a literal: engines type a bare 1 differently.
      expect(await run(session, 'SELECT 1')).toHaveLength(1)
    })

    test('inspects primary key and UPDATE permission for tables, returning null for views', async () => {
      const schemaName = typeof target.schema === 'function' ? target.schema() : target.schema
      const info = await session.tableEditInfo(schemaName, 'items')
      expect(info).toMatchObject({
        schema: schemaName,
        table: 'items',
        primaryKey: ['id'],
        canUpdate: true,
      })
      expect(info?.columns.map((c) => c.name)).toEqual(['id', 'name'])
      expect(await session.tableEditInfo(schemaName, 'item_names')).toBeNull()
    })

    test('applies row updates in a transaction and rolls back if any row is missing', async () => {
      const schemaName = typeof target.schema === 'function' ? target.schema() : target.schema
      await run(session, "INSERT INTO items (id, name) VALUES (1, 'alpha'), (2, 'beta')")

      const applied = await session.applyUpdates(
        schemaName,
        'items',
        ['id'],
        [
          { keyValues: [1], changes: [{ column: 'name', value: 'alpha-updated' }] },
          { keyValues: [2], changes: [{ column: 'name', value: null }] },
        ],
      )
      expect(applied).toEqual({ updatedRows: 2 })
      expect(await run(session, 'SELECT id, name FROM items ORDER BY id')).toEqual([
        [1, 'alpha-updated'],
        [2, null],
      ])

      await expect(
        session.applyUpdates(
          schemaName,
          'items',
          ['id'],
          [
            { keyValues: [1], changes: [{ column: 'name', value: 'should-rollback' }] },
            { keyValues: [999], changes: [{ column: 'name', value: 'missing-row' }] },
          ],
        ),
      ).rejects.toThrow(/matched 0/)
      // The first update in the failed batch was rolled back.
      expect(await run(session, 'SELECT name FROM items WHERE id = 1')).toEqual([['alpha-updated']])
    })

    test('filters full table rows with case-insensitive fuzzy SQL across engines', async () => {
      await run(
        session,
        "INSERT INTO items (id, name) VALUES (1, 'Alpha_100%'), (2, 'beta test'), (3, NULL)",
      )
      const baseSql = `SELECT id, name FROM ${session.quoteIdent('items')} ORDER BY id LIMIT 1`

      const fuzzySql = buildFilteredSql(
        baseSql,
        [{ column: 'name', value: 'BETA' }],
        session.dialect,
        (col) => session.quoteIdent(col),
      )
      expect(await run(session, fuzzySql)).toEqual([[2, 'beta test']])

      const specialSql = buildFilteredSql(
        baseSql,
        [{ column: 'name', value: '100%' }],
        session.dialect,
        (col) => session.quoteIdent(col),
      )
      expect(await run(session, specialSql)).toEqual([[1, 'Alpha_100%']])

      const nullSql = buildFilteredSql(
        baseSql,
        [{ column: 'name', value: 'is null' }],
        session.dialect,
        (col) => session.quoteIdent(col),
      )
      expect(await run(session, nullSql)).toEqual([[3, null]])
    })
  })
}

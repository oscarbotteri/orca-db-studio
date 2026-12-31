// Unit and worker tests for inline cell editing (single-table detection, draft state, preview & apply). D1, D2
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mockHost, mountWorker } from 'orca/testing'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createDraftStore } from '../../src/editor/draft-edits'
import * as worker from '../../src/worker/index'
import { singleTableTarget } from '../../src/worker/single-table'

describe('singleTableTarget', () => {
  test('extracts schema and table from simple single-table SELECT statements', () => {
    expect(singleTableTarget('SELECT * FROM "public"."orders" LIMIT 100')).toEqual({
      schema: 'public',
      table: 'orders',
    })
    expect(
      singleTableTarget('SELECT id, name FROM `dev_db`.`users` WHERE id > 1 ORDER BY id'),
    ).toEqual({ schema: 'dev_db', table: 'users' })
    expect(singleTableTarget('-- leading comment\nSELECT * FROM items t LIMIT 50;')).toEqual({
      table: 'items',
    })
    expect(singleTableTarget('SELECT * FROM "odd ""tbl""" AS o WHERE o.id = 1')).toEqual({
      table: 'odd "tbl"',
    })
  })

  test('returns undefined for joins, aggregations, unions, CTEs, subqueries and DML', () => {
    expect(singleTableTarget('SELECT * FROM a JOIN b ON a.id = b.id')).toBeUndefined()
    expect(singleTableTarget('SELECT * FROM a, b WHERE a.id = b.id')).toBeUndefined()
    expect(singleTableTarget('SELECT id FROM a GROUP BY id')).toBeUndefined()
    expect(singleTableTarget('SELECT DISTINCT id FROM a')).toBeUndefined()
    expect(singleTableTarget('SELECT id FROM a UNION SELECT id FROM b')).toBeUndefined()
    expect(singleTableTarget('WITH x AS (SELECT 1) SELECT * FROM x')).toBeUndefined()
    expect(singleTableTarget('SELECT * FROM (SELECT 1) sub')).toBeUndefined()
    expect(singleTableTarget("UPDATE items SET name = 'x' WHERE id = 1")).toBeUndefined()
  })
})

describe('createDraftStore', () => {
  test('tracks modified cells, groups row count, and drops entries reverted to original', () => {
    const store = createDraftStore()
    expect(store.size).toBe(0)

    expect(
      store.set({
        row: 0,
        column: 1,
        columnName: 'name',
        original: 'alice',
        originalDisplay: 'alice',
        value: 'bob',
      }),
    ).toBe(true)
    expect(
      store.set({
        row: 0,
        column: 2,
        columnName: 'note',
        original: null,
        originalDisplay: null,
        value: 'hello',
      }),
    ).toBe(true)
    expect(store.size).toBe(2)
    expect(store.rowCount).toBe(1)
    expect(store.toPendingEdits()).toEqual([
      { row: 0, column: 'name', value: 'bob' },
      { row: 0, column: 'note', value: 'hello' },
    ])

    // Editing back to original removes the draft cell.
    expect(
      store.set({
        row: 0,
        column: 1,
        columnName: 'name',
        original: 'alice',
        originalDisplay: 'alice',
        value: 'alice',
      }),
    ).toBe(false)
    expect(store.size).toBe(1)
    expect(store.get(0, 1)).toBeUndefined()

    store.clear()
    expect(store.size).toBe(0)
  })
})

describe('worker inline table editing', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'db-studio-edit-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function createDb(file: string, sql: string): Promise<string> {
    await mkdir(join(file, '..'), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec(sql)
    db.close()
    return file
  }

  test('detects editability, previews SQL, and applies transactional updates', async () => {
    const file = await createDb(
      join(root, 'shop.db'),
      `CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT, note TEXT);
       INSERT INTO orders VALUES (1, 'Alice', 'rush'), (2, 'Bob', NULL);
       CREATE TABLE no_pk (label TEXT);
       INSERT INTO no_pk VALUES ('x');`,
    )
    const w = await mountWorker(worker, { host: mockHost() })
    const { ref } = await w.request('connection.save', {
      form: { name: 'Shop', engine: 'sqlite', path: file },
    })

    // Table with PK: editable
    await w.request('query.run', {
      ref,
      sql: 'SELECT * FROM "main"."orders" ORDER BY id LIMIT 100',
      documentId: 'doc-1',
    })
    const ctx = await w.request('table.editContext', {
      ref,
      sql: 'SELECT * FROM "main"."orders" ORDER BY id LIMIT 100',
      documentId: 'doc-1',
    })
    expect(ctx.editable).toEqual({
      schema: 'main',
      table: 'orders',
      primaryKey: ['id'],
      keyColumnIndices: [0],
      readOnlyColumns: [],
    })

    // Preview SQL groups edits on the same row and escapes quotes/NULL
    const edits = [
      { row: 0, column: 'customer', value: "O'Connor" },
      { row: 0, column: 'note', value: null },
      { row: 1, column: 'note', value: 'priority' },
    ]
    const preview = await w.request('table.previewUpdates', {
      ref,
      documentId: 'doc-1',
      schema: 'main',
      table: 'orders',
      primaryKey: ['id'],
      edits,
    })
    expect(preview.sql).toBe(
      [
        'BEGIN;',
        'UPDATE "main"."orders" SET "customer" = \'O\'\'Connor\', "note" = NULL WHERE "id" = 1;',
        'UPDATE "main"."orders" SET "note" = \'priority\' WHERE "id" = 2;',
        'COMMIT;',
      ].join('\n'),
    )

    // Apply updates and verify persisted state
    const applied = await w.request('table.applyUpdates', {
      ref,
      documentId: 'doc-1',
      schema: 'main',
      table: 'orders',
      primaryKey: ['id'],
      edits,
    })
    expect(applied).toEqual({ updatedRows: 2 })

    const after = await w.request('query.run', {
      ref,
      sql: 'SELECT id, customer, note FROM "main"."orders" ORDER BY id',
      documentId: 'doc-1',
    })
    expect(after.rows).toEqual([
      [1, "O'Connor", null],
      [2, 'Bob', 'priority'],
    ])

    // Table without PK: read-only with reason
    await w.request('query.run', {
      ref,
      sql: 'SELECT * FROM "main"."no_pk"',
      documentId: 'doc-2',
    })
    const noPkCtx = await w.request('table.editContext', {
      ref,
      sql: 'SELECT * FROM "main"."no_pk"',
      documentId: 'doc-2',
    })
    expect(noPkCtx.editable).toBeUndefined()
    expect(noPkCtx.reason).toMatch(/no primary key/i)

    // Query omitting PK column: read-only with reason
    await w.request('query.run', {
      ref,
      sql: 'SELECT customer FROM "main"."orders"',
      documentId: 'doc-3',
    })
    const missingPkCtx = await w.request('table.editContext', {
      ref,
      sql: 'SELECT customer FROM "main"."orders"',
      documentId: 'doc-3',
    })
    expect(missingPkCtx.editable).toBeUndefined()
    expect(missingPkCtx.reason).toMatch(/primary key/i)

    await w.deactivate()
  })

  test('marks a read-only SQLite file as non-editable with a permission reason', async () => {
    const file = await createDb(
      join(root, 'readonly.db'),
      "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'a');",
    )
    await chmod(file, 0o444)
    const w = await mountWorker(worker, { host: mockHost() })
    try {
      const { ref } = await w.request('connection.save', {
        form: { name: 'RO', engine: 'sqlite', path: file },
      })
      await w.request('query.run', {
        ref,
        sql: 'SELECT * FROM "main"."items"',
        documentId: 'doc-ro',
      })
      const ctx = await w.request('table.editContext', {
        ref,
        sql: 'SELECT * FROM "main"."items"',
        documentId: 'doc-ro',
      })
      expect(ctx.editable).toBeUndefined()
      expect(ctx.reason).toMatch(/no UPDATE permission/i)
    } finally {
      await w.deactivate()
      await chmod(file, 0o644).catch(() => undefined)
    }
  })
})

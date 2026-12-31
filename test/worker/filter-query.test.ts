// Unit and worker tests for column fuzzy filtering (client matching, SQL builder, full-table filterQuery). G2
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mockHost, mountWorker } from 'orca/testing'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { matchesCellFilter, matchesRowFilters } from '../../src/editor/column-filter'
import { buildFilteredSql, stripTrailingLimit } from '../../src/worker/filter-sql'
import * as worker from '../../src/worker/index'

describe('matchesCellFilter and matchesRowFilters', () => {
  test('matches case-insensitive substrings and special NULL keywords', () => {
    expect(matchesCellFilter('Hello World', 'world')).toBe(true)
    expect(matchesCellFilter('Hello World', 'xyz')).toBe(false)
    expect(matchesCellFilter(null, 'null')).toBe(false)
    expect(matchesCellFilter(null, 'is null')).toBe(true)
    expect(matchesCellFilter('abc', 'is null')).toBe(false)
    expect(matchesCellFilter('abc', 'IS NOT NULL')).toBe(true)
    expect(matchesCellFilter(null, 'is not null')).toBe(false)
  })

  test('combines multiple column filters with AND', () => {
    const row = ['42', 'Alice Smith', null]
    expect(matchesRowFilters(row, ['4', 'smith', 'is null'])).toBe(true)
    expect(matchesRowFilters(row, ['4', 'bob', ''])).toBe(false)
    expect(matchesRowFilters(row, ['', '', ''])).toBe(true)
  })
})

describe('stripTrailingLimit and buildFilteredSql', () => {
  const quoteDouble = (name: string) => `"${name.replaceAll('"', '""')}"`
  const quoteBacktick = (name: string) => `\`${name.replaceAll('`', '``')}\``

  test('strips trailing top-level LIMIT while preserving inner queries and WHERE clauses', () => {
    expect(stripTrailingLimit('SELECT * FROM "t" LIMIT 100;')).toBe('SELECT * FROM "t"')
    expect(stripTrailingLimit('SELECT * FROM "t" ORDER BY id LIMIT 50 OFFSET 10')).toBe(
      'SELECT * FROM "t" ORDER BY id',
    )
    expect(stripTrailingLimit('SELECT * FROM (SELECT * FROM "t" LIMIT 5) sub')).toBe(
      'SELECT * FROM (SELECT * FROM "t" LIMIT 5) sub',
    )
  })

  test('builds dialect-specific fuzzy predicates and escapes special characters', () => {
    expect(
      buildFilteredSql(
        'SELECT * FROM "public"."orders" LIMIT 100',
        [{ column: 'note', value: "50%_O'Brien" }],
        'postgres',
        quoteDouble,
      ),
    ).toBe(
      `SELECT * FROM (SELECT * FROM "public"."orders") AS "_db_studio_filter" WHERE CAST("note" AS TEXT) ILIKE '%50\\%\\_O''Brien%' ESCAPE '\\'`,
    )

    expect(
      buildFilteredSql(
        'SELECT * FROM `orders` LIMIT 100',
        [{ column: 'note', value: '50% off' }],
        'mysql',
        quoteBacktick,
      ),
    ).toBe(
      "SELECT * FROM (SELECT * FROM `orders`) AS `_db_studio_filter` WHERE LOWER(CAST(`note` AS CHAR)) LIKE '%50\\% off%'",
    )

    expect(
      buildFilteredSql(
        'SELECT * FROM "orders" LIMIT 100',
        [{ column: 'note', value: 'is null' }],
        'sqlite',
        quoteDouble,
      ),
    ).toBe('SELECT * FROM (SELECT * FROM "orders") AS "_db_studio_filter" WHERE "note" IS NULL')
  })

  test('rejects non-SELECT statements for server-side filtering', () => {
    expect(() =>
      buildFilteredSql(
        'PRAGMA table_info(orders)',
        [{ column: 'name', value: 'a' }],
        'sqlite',
        quoteDouble,
      ),
    ).toThrow(/only supported for SELECT/i)
  })
})

describe('worker table.filterQuery', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'db-studio-filter-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  test('searches beyond the base query LIMIT and keeps filtered rows editable', async () => {
    const file = join(root, 'items.db')
    await mkdir(root, { recursive: true })
    const db = new DatabaseSync(file)
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, tag TEXT);
      INSERT INTO items VALUES
        (1, 'Alpha', 'v1'),
        (2, 'Beta', 'v1'),
        (3, 'Gamma', 'v2'),
        (4, 'Delta Target', 'v2'),
        (5, 'Epsilon Target', NULL);
    `)
    db.close()

    const w = await mountWorker(worker, { host: mockHost() })
    const { ref } = await w.request('connection.save', {
      form: { name: 'Items', engine: 'sqlite', path: file },
    })

    const baseSql = 'SELECT * FROM "main"."items" ORDER BY id LIMIT 2'
    const unfiltered = await w.request('query.run', { ref, sql: baseSql, documentId: 'doc-f' })
    expect(unfiltered.rows).toHaveLength(2)

    // Filtering searches the full table past LIMIT 2
    const filtered = await w.request('table.filterQuery', {
      ref,
      sql: baseSql,
      documentId: 'doc-f',
      filters: [
        { column: 'name', value: 'target' },
        { column: 'tag', value: 'is null' },
      ],
    })
    expect(filtered.rows).toEqual([[5, 'Epsilon Target', null]])

    // Filtered rows stay editable via the base query's editContext
    const ctx = await w.request('table.editContext', { ref, sql: baseSql, documentId: 'doc-f' })
    expect(ctx.editable?.primaryKey).toEqual(['id'])

    await w.request('table.applyUpdates', {
      ref,
      documentId: 'doc-f',
      schema: 'main',
      table: 'items',
      primaryKey: ['id'],
      edits: [{ row: 0, column: 'tag', value: 'tagged' }],
    })
    const check = await w.request('query.run', {
      ref,
      sql: 'SELECT tag FROM "main"."items" WHERE id = 5',
      documentId: 'doc-f',
    })
    expect(check.rows).toEqual([['tagged']])

    await w.deactivate()
  })
})

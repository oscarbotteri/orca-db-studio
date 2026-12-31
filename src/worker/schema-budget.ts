// Keeps worker metadata answers within one plugin.request answer (1 MiB), whatever the engine returned.
import type { ColumnTree, SchemaNode, SchemaTree, TableColumns } from '../protocol'

/** Under the 1 MiB answer limit, leaving room for the request envelope. */
export const SCHEMA_BUDGET_BYTES = 900 * 1024

function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

/**
 * Every table stays; a table whose columns no longer fit keeps its name and loses its columns.
 * Table names alone are not trimmed: a database with that many tables fails the request, and the
 * editor stays on keywords.
 */
export function fitToBudget(tree: ColumnTree): ColumnTree {
  const bare = tree.tables.map((table): TableColumns => ({ ...table, columns: [] }))
  let left = SCHEMA_BUDGET_BYTES - size({ defaultSchema: tree.defaultSchema, tables: bare })
  const tables = tree.tables.map((table, index) => {
    const extra = size(table.columns) - size([])
    if (extra > left) return bare[index] ?? table
    left -= extra
    return table
  })
  return { defaultSchema: tree.defaultSchema, tables }
}

/**
 * Keeps the explorer's schema tree under the 1 MiB answer limit. Every schema stays; once the
 * byte budget runs out, remaining objects in later schemas are trimmed so the response still fits.
 */
export function fitSchemaTreeToBudget(tree: SchemaTree, budget = SCHEMA_BUDGET_BYTES): SchemaTree {
  if (size(tree) <= budget) return tree
  const bare: SchemaNode[] = tree.schemas.map((schema) => ({ name: schema.name, objects: [] }))
  let left = budget - size({ schemas: bare })
  if (left <= 0) return { schemas: bare }

  const schemas: SchemaNode[] = tree.schemas.map((schema, index) => {
    const full = size(schema.objects) - size([])
    if (full <= left) {
      left -= full
      return schema
    }
    const kept: SchemaNode['objects'] = []
    for (const object of schema.objects) {
      // Account for the comma separator once at least one item is in the array.
      const cost = size(object) + (kept.length > 0 ? 1 : 0)
      if (cost > left) break
      kept.push(object)
      left -= cost
    }
    return kept.length > 0 ? { name: schema.name, objects: kept } : (bare[index] ?? schema)
  })
  return { schemas }
}

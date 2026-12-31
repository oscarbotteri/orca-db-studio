import { describe, expect, test } from 'vitest'
import type { SchemaTree } from '../../src/protocol'
import { fitSchemaTreeToBudget } from '../../src/worker/schema-budget'

describe('fitSchemaTreeToBudget', () => {
  test('returns a tree that fits within the budget unchanged', () => {
    const tree: SchemaTree = {
      schemas: [
        {
          name: 'public',
          objects: [
            { name: 'orders', kind: 'table' },
            { name: 'recent_orders', kind: 'view' },
          ],
        },
      ],
    }

    expect(fitSchemaTreeToBudget(tree, 1024)).toEqual(tree)
  })

  test('keeps every schema name and trims objects to stay within the byte budget', () => {
    const tree: SchemaTree = {
      schemas: Array.from({ length: 10 }, (_, s) => ({
        name: `schema_${s}`,
        objects: Array.from({ length: 50 }, (_, t) => ({
          name: `table_with_long_name_${s}_${t}`,
          kind: 'table',
        })),
      })),
    }
    const budget = 4096

    const fitted = fitSchemaTreeToBudget(tree, budget)

    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(budget)
    expect(fitted.schemas.map((s) => s.name)).toEqual(tree.schemas.map((s) => s.name))
    expect(fitted.schemas[0]?.objects.length).toBeGreaterThan(0)
  })
})

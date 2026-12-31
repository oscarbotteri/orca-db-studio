// Draft cell edits for the query result grid, held until Apply or Discard. D1, D2
import type { PendingCellEdit } from '../protocol'

export interface DraftCell {
  row: number
  column: number
  columnName: string
  /** Original untruncated value read from the worker (`null` for SQL NULL). */
  original: string | null
  /** Original display value shown in the grid before editing. */
  originalDisplay: string | null
  /** New draft value (`null` for SQL NULL). */
  value: string | null
}

function cellKey(row: number, column: number): string {
  return `${row}:${column}`
}

export interface DraftStore {
  readonly size: number
  readonly rowCount: number
  get(row: number, column: number): DraftCell | undefined
  set(cell: DraftCell): boolean
  clear(): void
  entries(): DraftCell[]
  toPendingEdits(): PendingCellEdit[]
}

/** Tracks pending inline cell edits, dropping an entry when edited back to its original value. */
export function createDraftStore(): DraftStore {
  const cells = new Map<string, DraftCell>()

  return {
    get size() {
      return cells.size
    },
    get rowCount() {
      return new Set([...cells.values()].map((c) => c.row)).size
    },
    get(row, column) {
      return cells.get(cellKey(row, column))
    },
    set(cell) {
      const key = cellKey(cell.row, cell.column)
      if (cell.value === cell.original) {
        cells.delete(key)
        return false
      }
      cells.set(key, cell)
      return true
    },
    clear() {
      cells.clear()
    },
    entries() {
      return [...cells.values()]
    },
    toPendingEdits() {
      return [...cells.values()].map((c) => ({
        row: c.row,
        column: c.columnName,
        value: c.value,
      }))
    },
  }
}

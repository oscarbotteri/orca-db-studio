// Query result grid, cut off at the row limit, with the full-value panel, column filtering and inline cell editing. G1, G2, G3, D1, D2
import type {
  CellValue,
  ColumnFilter,
  PendingCellEdit,
  QueryEditContext,
  QueryResult,
  TableEditContextResult,
} from '../protocol'
import { matchesRowFilters } from './column-filter'
import { createDraftStore } from './draft-edits'

export interface GridModel {
  headers: string[]
  /** `null` is SQL NULL, which the grid draws apart from the text "NULL". */
  rows: (string | null)[][]
  /** Shown above the grid when rows were cut off, or the count for a statement without rows. */
  notice: string | undefined
}

export interface GridEditHandlers {
  readCell(row: number, column: number): Promise<CellValue>
  preview(ctx: QueryEditContext, edits: PendingCellEdit[]): Promise<string>
  apply(ctx: QueryEditContext, edits: PendingCellEdit[]): Promise<void>
}

export interface GridFilterHandlers {
  /** Whether pressing Enter / clicking "Query DB" can run a server-side filtered query. */
  canQueryServer: boolean
  /** Initial filter values to preserve when re-rendering after a server-side filter query. */
  initialFilters?: ColumnFilter[]
  /** Whether the rows shown came from a server-side DB filter query. */
  serverFiltered?: boolean
  /** Runs a server-side filter query, or restores the base query when `filters` is empty. */
  onQueryServer(filters: ColumnFilter[]): Promise<void>
}

export interface GridController {
  setEditContext(context: TableEditContextResult): void
}

const DISPLAY_CHARS = 300

function cell(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function displayText(value: string | null): string {
  if (value === null) return 'NULL'
  return value.length > DISPLAY_CHARS ? value.slice(0, DISPLAY_CHARS) : value
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

export function gridModel(result: QueryResult): GridModel {
  let notice: string | undefined
  if (result.truncated) {
    notice = `Showing the first ${plural(result.rows.length, 'row')}. The row limit cut the result off.`
  } else if (result.columns.length === 0 && result.affectedRows !== undefined) {
    notice = `${plural(result.affectedRows, 'row')} affected.`
  }
  return { headers: result.columns, rows: result.rows.map((row) => row.map(cell)), notice }
}

export interface FullValueModel {
  /** Pretty-printed when the value is a JSON object or array. */
  text: string
  isNull: boolean
  /** Set when the value was too large to show in full and was cut. */
  notice: string | undefined
}

function prettyJson(text: string): string {
  if (!/^\s*[{[]/.test(text)) return text
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

export function fullValueModel(value: CellValue): FullValueModel {
  if (value.text === null) return { text: '', isNull: true, notice: undefined }
  if (value.cut) {
    return {
      text: value.text,
      isNull: false,
      notice: 'Showing the first part of the value: it is too large to show in full and was cut.',
    }
  }
  return { text: prettyJson(value.text), isNull: false, notice: undefined }
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function setCellDisplay(td: HTMLTableCellElement, value: string | null, dirty: boolean): void {
  td.classList.remove('editing')
  td.classList.toggle('null', value === null)
  td.classList.toggle('dirty', dirty)
  td.textContent = displayText(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Fills `into` with the grid; cell text goes in as text, never as markup. */
export function renderGrid(
  into: HTMLElement,
  result: QueryResult,
  onSelect: (row: number, column: number) => void,
  editHandlers?: GridEditHandlers,
  filterHandlers?: GridFilterHandlers,
): GridController {
  const model = gridModel(result)
  const children: HTMLElement[] = []
  if (model.notice) children.push(element('div', 'notice', model.notice))

  const filterBar = element('div', 'filter-bar')
  filterBar.hidden = true
  const filterStatus = element('span', 'filter-status')
  const queryDbBtn = element('button', 'query-db', 'Query DB')
  const clearFiltersBtn = element('button', '', 'Clear filters')
  filterBar.append(filterStatus, queryDbBtn, clearFiltersBtn)

  const editBar = element('div', 'edit-bar')
  editBar.hidden = true
  const editStatus = element('span', 'edit-status')
  const previewBtn = element('button', '', 'Preview SQL')
  const applyBtn = element('button', 'apply', 'Apply')
  const discardBtn = element('button', '', 'Discard')
  editBar.append(editStatus, previewBtn, applyBtn, discardBtn)

  const previewBox = element('pre', 'sql-preview')
  previewBox.hidden = true
  const editErrorBox = element('div', 'edit-error')
  editErrorBox.hidden = true

  let editContext: QueryEditContext | undefined
  let readOnlyCols = new Set<number>()
  let editReason: string | undefined
  let applying = false
  let activeEditor: { commit: () => void; cancel: () => void } | undefined
  const draft = createDraftStore()
  const cellElements = new Map<string, HTMLTableCellElement>()

  function showEditError(message: string | undefined): void {
    if (!message) {
      editErrorBox.hidden = true
      editErrorBox.textContent = ''
    } else {
      editErrorBox.hidden = false
      editErrorBox.textContent = message
    }
  }

  function updateEditBar(): void {
    if (!editHandlers) return
    if (!editContext) {
      if (editReason) {
        editBar.hidden = false
        editStatus.textContent = editReason
        previewBtn.hidden = true
        applyBtn.hidden = true
        discardBtn.hidden = true
      } else {
        editBar.hidden = true
      }
      previewBox.hidden = true
      return
    }
    editBar.hidden = false
    const count = draft.size
    if (count === 0) {
      editStatus.textContent = 'Editable · Double-click a cell to edit'
      previewBtn.hidden = true
      applyBtn.hidden = true
      discardBtn.hidden = true
      previewBox.hidden = true
    } else {
      editStatus.textContent = `${plural(count, 'unsaved change')} (${plural(draft.rowCount, 'row')})`
      previewBtn.hidden = false
      applyBtn.hidden = false
      discardBtn.hidden = false
      previewBtn.disabled = applying
      applyBtn.disabled = applying
      discardBtn.disabled = applying
      applyBtn.textContent = applying ? 'Applying…' : 'Apply'
    }
  }

  async function refreshPreviewIfOpen(): Promise<void> {
    if (previewBox.hidden || !editContext || !editHandlers) return
    if (draft.size === 0) {
      previewBox.hidden = true
      return
    }
    try {
      previewBox.textContent = await editHandlers.preview(editContext, draft.toPendingEdits())
    } catch (error) {
      showEditError(errorMessage(error))
    }
  }

  previewBtn.addEventListener('click', () => {
    activeEditor?.commit()
    if (!editContext || !editHandlers || draft.size === 0) return
    if (!previewBox.hidden) {
      previewBox.hidden = true
      return
    }
    showEditError(undefined)
    previewBox.hidden = false
    previewBox.textContent = 'Loading SQL preview…'
    void editHandlers
      .preview(editContext, draft.toPendingEdits())
      .then((sql) => {
        previewBox.textContent = sql
      })
      .catch((error: unknown) => {
        previewBox.hidden = true
        showEditError(errorMessage(error))
      })
  })

  discardBtn.addEventListener('click', () => {
    activeEditor?.cancel()
    for (const entry of draft.entries()) {
      const td = cellElements.get(`${entry.row}:${entry.column}`)
      if (td) setCellDisplay(td, entry.originalDisplay, false)
    }
    draft.clear()
    previewBox.hidden = true
    showEditError(undefined)
    updateEditBar()
  })

  applyBtn.addEventListener('click', () => {
    activeEditor?.commit()
    if (!editContext || !editHandlers || draft.size === 0 || applying) return
    applying = true
    showEditError(undefined)
    updateEditBar()
    void editHandlers.apply(editContext, draft.toPendingEdits()).catch((error: unknown) => {
      applying = false
      showEditError(errorMessage(error))
      updateEditBar()
    })
  })

  async function beginCellEdit(
    td: HTMLTableCellElement,
    rowIndex: number,
    colIndex: number,
  ): Promise<void> {
    if (!editContext || !editHandlers || applying || readOnlyCols.has(colIndex)) return
    if (td.classList.contains('editing')) return
    activeEditor?.commit()
    showEditError(undefined)

    const columnName = model.headers[colIndex]
    if (columnName === undefined) return
    const originalDisplay = model.rows[rowIndex]?.[colIndex] ?? null
    const existing = draft.get(rowIndex, colIndex)

    let originalFull: string | null
    let initialValue: string | null
    if (existing) {
      originalFull = existing.original
      initialValue = existing.value
    } else {
      let cellData: CellValue
      try {
        cellData = await editHandlers.readCell(rowIndex, colIndex)
      } catch (error) {
        showEditError(errorMessage(error))
        return
      }
      if (cellData.cut) {
        showEditError('Cell value exceeds 1 MiB and cannot be edited inline.')
        return
      }
      originalFull = cellData.text
      initialValue = cellData.text
    }

    // Re-check in case another action happened while reading the full cell value.
    if (applying || !td.isConnected) return

    const multiline = initialValue?.includes('\n') ?? false
    const input = multiline ? document.createElement('textarea') : document.createElement('input')
    input.className = 'cell-editor'
    if (input instanceof HTMLInputElement) input.type = 'text'
    input.value = initialValue ?? ''
    if (initialValue === null) input.placeholder = 'NULL'

    const nullBtn = element('button', 'cell-null-btn', 'NULL')
    nullBtn.type = 'button'
    nullBtn.title = 'Set cell to SQL NULL'

    const wrap = element('div', 'cell-editor-wrap')
    wrap.append(input, nullBtn)

    td.classList.add('editing')
    td.classList.remove('null')
    td.replaceChildren(wrap)
    input.focus()
    input.select()

    let finished = false

    function finish(nextValue: string | null, save: boolean): void {
      if (finished) return
      finished = true
      activeEditor = undefined
      if (save) {
        const dirty = draft.set({
          row: rowIndex,
          column: colIndex,
          columnName: columnName ?? '',
          original: originalFull,
          originalDisplay,
          value: nextValue,
        })
        setCellDisplay(td, dirty ? nextValue : originalDisplay, dirty)
        updateEditBar()
        void refreshPreviewIfOpen()
      } else {
        const current = draft.get(rowIndex, colIndex)
        setCellDisplay(td, current ? current.value : originalDisplay, current !== undefined)
      }
    }

    activeEditor = {
      commit: () => {
        // Keep NULL untouched if it started as NULL and user didn't type anything.
        const val = initialValue === null && input.value === '' ? null : input.value
        finish(val, true)
      },
      cancel: () => finish(initialValue, false),
    }

    nullBtn.addEventListener('mousedown', (event) => {
      event.preventDefault()
      finish(null, true)
    })

    input.addEventListener('keydown', (event) => {
      if (!(event instanceof KeyboardEvent)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        activeEditor?.cancel()
      } else if (event.key === 'Enter' && (!multiline || event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        activeEditor?.commit()
      }
    })

    input.addEventListener('blur', () => {
      activeEditor?.commit()
    })
  }

  let tableEl: HTMLTableElement | undefined
  const rowElements: HTMLTableRowElement[] = []
  const filterInputs: HTMLInputElement[] = []
  let emptyRowEl: HTMLTableRowElement | undefined
  let queryingServer = false

  function currentFilterValues(): string[] {
    return filterInputs.map((inp) => inp.value)
  }

  function activeColumnFilters(): ColumnFilter[] {
    const out: ColumnFilter[] = []
    for (let i = 0; i < filterInputs.length; i++) {
      const value = filterInputs[i]?.value ?? ''
      const column = model.headers[i]
      if (value.length > 0 && column !== undefined) out.push({ column, value })
    }
    return out
  }

  function rowValuesForFilter(rowIndex: number): (string | null)[] {
    const base = model.rows[rowIndex] ?? []
    return base.map((val, colIdx) => {
      const edited = draft.get(rowIndex, colIdx)
      return edited ? edited.value : val
    })
  }

  function updateFilterBar(visibleCount: number): void {
    const total = model.rows.length
    const hasInput = filterInputs.some((inp) => inp.value.length > 0)
    const serverFiltered = Boolean(filterHandlers?.serverFiltered)
    if (!hasInput && !serverFiltered) {
      filterBar.hidden = true
      return
    }
    filterBar.hidden = false
    const canQuery = Boolean(filterHandlers?.canQueryServer)
    if (serverFiltered) {
      filterStatus.textContent =
        visibleCount === total
          ? `DB filter active · ${plural(visibleCount, 'row')}`
          : `DB filter active · Showing ${visibleCount} of ${plural(total, 'row')}`
    } else {
      const hintText = canQuery ? ' · Press Enter to query full table' : ''
      filterStatus.textContent = `Showing ${visibleCount} of ${plural(total, 'row')}${hintText}`
    }
    queryDbBtn.hidden = !canQuery || !hasInput
    queryDbBtn.disabled = queryingServer
    queryDbBtn.textContent = queryingServer ? 'Querying…' : 'Query DB'
    clearFiltersBtn.hidden = false
    clearFiltersBtn.disabled = queryingServer
  }

  function applyClientFilter(): void {
    const queries = currentFilterValues()
    let visible = 0
    for (let i = 0; i < rowElements.length; i++) {
      const tr = rowElements[i]
      if (!tr) continue
      const match = matchesRowFilters(rowValuesForFilter(i), queries)
      tr.hidden = !match
      if (match) visible += 1
    }
    if (emptyRowEl) emptyRowEl.hidden = visible > 0
    updateFilterBar(visible)
  }

  function runServerFilter(filters: ColumnFilter[]): void {
    if (!filterHandlers?.canQueryServer || queryingServer) return
    activeEditor?.commit()
    if (draft.size > 0) {
      showEditError('Apply or discard unsaved changes before querying the database.')
      return
    }
    queryingServer = true
    showEditError(undefined)
    applyClientFilter()
    void filterHandlers.onQueryServer(filters).catch((error: unknown) => {
      queryingServer = false
      showEditError(errorMessage(error))
      applyClientFilter()
    })
  }

  queryDbBtn.addEventListener('click', () => {
    runServerFilter(activeColumnFilters())
  })

  clearFiltersBtn.addEventListener('click', () => {
    for (const inp of filterInputs) inp.value = ''
    if (filterHandlers?.serverFiltered) {
      runServerFilter([])
    } else {
      applyClientFilter()
    }
  })

  if (model.headers.length > 0) {
    children.push(filterBar, editBar, previewBox, editErrorBox)
    const table = element('table', 'grid')
    tableEl = table
    const thead = table.createTHead()
    const head = thead.insertRow()
    for (const header of model.headers) head.append(element('th', '', header))

    const initialByCol = new Map(
      (filterHandlers?.initialFilters ?? []).map((f) => [f.column, f.value]),
    )
    const filterRow = thead.insertRow()
    filterRow.className = 'filter-row'
    for (const header of model.headers) {
      const th = document.createElement('th')
      const input = document.createElement('input')
      input.type = 'search'
      input.className = 'col-filter'
      input.placeholder = 'Filter…'
      input.setAttribute('aria-label', `Filter ${header}`)
      input.value = initialByCol.get(header) ?? ''
      input.addEventListener('input', () => applyClientFilter())
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && filterHandlers?.canQueryServer) {
          event.preventDefault()
          runServerFilter(activeColumnFilters())
        } else if (event.key === 'Escape') {
          if (input.value.length > 0) {
            event.preventDefault()
            input.value = ''
            applyClientFilter()
          } else {
            input.blur()
          }
        }
      })
      filterInputs.push(input)
      th.append(input)
      filterRow.append(th)
    }

    const body = table.createTBody()
    model.rows.forEach((row, rowIndex) => {
      const tr = body.insertRow()
      row.forEach((value, colIndex) => {
        const td = value === null ? element('td', 'null', 'NULL') : element('td', '', value)
        cellElements.set(`${rowIndex}:${colIndex}`, td)
        tr.append(td)
      })
      tr.dataset.row = String(rowIndex)
      rowElements.push(tr)
    })

    emptyRowEl = body.insertRow()
    emptyRowEl.className = 'empty-row'
    const emptyTd = element('td', 'empty-cell', 'No matching rows')
    emptyTd.colSpan = model.headers.length
    emptyRowEl.append(emptyTd)
    emptyRowEl.hidden = model.rows.length > 0
    if (filterHandlers?.serverFiltered) {
      // Do not re-run client-side filtering on the initial DB-filtered rows: a match inside a
      // >300-char truncated cell is valid on the server even when past the display cut-off.
      updateFilterBar(model.rows.length)
    } else if (filterInputs.some((inp) => inp.value.length > 0)) {
      applyClientFilter()
    }

    table.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return
      if (event.target.closest('.cell-editor-wrap')) return
      const td = event.target.closest('td')
      const tr = td?.closest('tr')
      if (!td || !tr || tr.dataset.row === undefined) return
      table.querySelector('td.selected')?.classList.remove('selected')
      td.classList.add('selected')
      onSelect(Number(tr.dataset.row), td.cellIndex)
    })
    table.addEventListener('dblclick', (event) => {
      if (!(event.target instanceof Element)) return
      if (event.target.closest('.cell-editor-wrap')) return
      const td = event.target.closest('td')
      const tr = td?.closest('tr')
      if (!td || !tr || tr.dataset.row === undefined) return
      void beginCellEdit(td, Number(tr.dataset.row), td.cellIndex)
    })
    children.push(table)
  }
  into.replaceChildren(...children)

  return {
    setEditContext(context) {
      editContext = context.editable
      editReason = context.reason
      readOnlyCols = new Set(context.editable?.readOnlyColumns ?? [])
      if (tableEl) {
        tableEl.classList.toggle('editable-grid', Boolean(editContext))
        for (const [key, td] of cellElements) {
          const colIdx = Number(key.split(':')[1])
          const canEditCell = Boolean(editContext) && !readOnlyCols.has(colIdx)
          td.classList.toggle('editable', canEditCell)
          td.title = canEditCell ? 'Double-click to edit' : ''
        }
      }
      updateEditBar()
    },
  }
}

export function renderError(into: HTMLElement, message: string): void {
  into.replaceChildren(element('div', 'error', message))
}

/** The panel under the grid: the selected cell's full value, or why it could not be read. */
export function renderFullValue(
  into: HTMLElement,
  state: FullValueModel | { error: string },
): void {
  if ('error' in state) {
    into.replaceChildren(element('div', 'error', state.error))
    return
  }
  const children: HTMLElement[] = []
  if (state.notice) children.push(element('div', 'notice', state.notice))
  children.push(state.isNull ? element('div', 'null', 'NULL') : element('pre', 'value', state.text))
  into.replaceChildren(...children)
}

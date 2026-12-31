// One list of saved and worktree connections, and the explorer tree. C1-C4, E1
import {
  Button,
  Callout,
  EmptyState,
  Heading,
  IconButton,
  Row,
  read,
  Skeleton,
  Stack,
  Text,
  Tree,
  type TreeItem,
} from 'orca'
import { panelDescription } from '../environment-label'
import type { ConnectionEntry, SchemaNode, SchemaTree } from '../protocol'
import { editError, openEditForm, openNewForm } from './connection-form-state'
import {
  connectionKey,
  connections,
  expanded,
  type Loadable,
  objects,
  openError,
  openTable,
  parseKey,
  schemaKey,
  type TableRef,
  toggle,
  treeKey,
} from './state'
import { WorkspacePicker } from './workspace-picker'

/** Orca's Tree caps total items across the whole tree at 2000; stay safely below it. */
export const MAX_TREE_ITEMS = 1900

/** Tree key of a table, which carries what opening it needs. */
function objectKey(ref: string, schema: string, table: string): string {
  return treeKey('object', ref, schema, table)
}

function tableOfKey(key: string): TableRef | undefined {
  const parts = parseKey(key)
  if (parts?.[0] !== 'object') return undefined
  const [, ref, schema, table] = parts
  if (typeof ref !== 'string' || typeof schema !== 'string' || typeof table !== 'string') {
    return undefined
  }
  return { ref, schema, table }
}

function buildTreeItems(
  entries: ConnectionEntry[],
  allObjects: Record<string, Loadable<SchemaTree>>,
  open: ReadonlySet<string>,
): TreeItem[] {
  // Reserve slots for every top-level connection row first so the list itself always renders.
  let remaining = Math.max(0, MAX_TREE_ITEMS - entries.length)

  // Reserve slots for schema/error rows of every expanded connection before spending budget on
  // individual table/view rows of expanded schemas.
  const connectionSchemas = new Map<string, { schemas: SchemaNode[]; omittedSchemas: number }>()
  for (const entry of entries) {
    if (!open.has(connectionKey(entry.ref))) continue
    const state = allObjects[entry.ref]
    if (state?.status === 'error') {
      if (remaining > 0) remaining -= 1
      continue
    }
    if (state?.status !== 'loaded') continue
    const all = state.value.schemas
    if (all.length <= remaining) {
      connectionSchemas.set(entry.ref, { schemas: all, omittedSchemas: 0 })
      remaining -= all.length
    } else if (remaining >= 1) {
      const shown = remaining - 1
      connectionSchemas.set(entry.ref, {
        schemas: all.slice(0, shown),
        omittedSchemas: all.length - shown,
      })
      remaining = 0
    } else {
      connectionSchemas.set(entry.ref, { schemas: [], omittedSchemas: 0 })
    }
  }

  function schemaItem(ref: string, schema: SchemaNode): TreeItem {
    const key = schemaKey(ref, schema.name)
    const base: TreeItem = { key, label: schema.name, icon: 'layers' }
    if (schema.objects.length === 0) return base
    if (!open.has(key)) return { ...base, hasChildren: true }

    let visible = schema.objects
    let omitted = 0
    if (visible.length > remaining) {
      if (remaining >= 1) {
        const take = remaining - 1
        omitted = visible.length - take
        visible = visible.slice(0, take)
        remaining = 0
      } else {
        visible = []
      }
    } else {
      remaining -= visible.length
    }

    const children: TreeItem[] = visible.map((object) => ({
      key: objectKey(ref, schema.name, object.name),
      label: object.name,
      icon: object.kind === 'view' ? 'file-text' : 'file',
      ...(object.kind === 'view' ? { description: 'view' } : {}),
    }))
    if (omitted > 0) {
      children.push({
        key: treeKey('truncated', ref, schema.name),
        label: `… ${omitted} more objects not shown (collapse other schemas to view)`,
        icon: 'info',
        disabled: true,
      })
    }
    return { ...base, children }
  }

  return entries.map((entry): TreeItem => {
    const worktree = entry.origin === 'worktree'
    const key = connectionKey(entry.ref)
    const item = {
      key,
      label: entry.name,
      description: panelDescription(entry),
      icon: worktree ? ('branch' as const) : ('database' as const),
    }
    if (!open.has(key)) return { ...item, hasChildren: true }

    const state = allObjects[entry.ref]
    if (state?.status === 'loaded') {
      const slice = connectionSchemas.get(entry.ref) ?? { schemas: [], omittedSchemas: 0 }
      const children = slice.schemas.map((s) => schemaItem(entry.ref, s))
      if (slice.omittedSchemas > 0) {
        children.push({
          key: treeKey('truncated-schemas', entry.ref),
          label: `… ${slice.omittedSchemas} more schemas not shown`,
          icon: 'info',
          disabled: true,
        })
      }
      return { ...item, children }
    }
    if (state?.status === 'error') {
      const error: TreeItem = {
        key: treeKey('error', entry.ref),
        label: state.error,
        icon: 'error',
        disabled: true,
      }
      return { ...item, children: [error] }
    }
    return { ...item, hasChildren: true }
  })
}

function connectionOfKey(key: string): string | undefined {
  const parts = parseKey(key)
  return parts?.[0] === 'connection' && typeof parts[1] === 'string' ? parts[1] : undefined
}

interface ConnectionTreeProps {
  entries: ConnectionEntry[]
}

function ConnectionTree({ entries }: ConnectionTreeProps) {
  const expandedKeys = read(expanded)
  const items = buildTreeItems(entries, read(objects), new Set(expandedKeys))
  return (
    <Tree
      label="Connections"
      items={items}
      expanded={expandedKeys}
      onToggle={({ key, expanded: isExpanded }) => toggle(key, isExpanded)}
      onAction={({ key }) => {
        const table = tableOfKey(key)
        if (table) return void openTable(table)
        const ref = connectionOfKey(key)
        // A worktree connection is edited in its .env.
        const entry = entries.find((e) => e.ref === ref)
        if (entry?.origin === 'saved') void openEditForm(entry.ref)
      }}
    />
  )
}

function ConnectionList({ entries }: ConnectionTreeProps) {
  if (entries.length === 0) {
    return (
      <EmptyState
        title="No connections"
        description="Add a database server or a SQLite file. A worktree whose .env defines the connection variable shows up here by itself."
        icon="database"
      >
        <Button onPress={() => openNewForm()}>New connection</Button>
      </EmptyState>
    )
  }
  return (
    <>
      <ConnectionTree entries={entries} />
      <Text muted>Press Enter on a saved connection to edit or delete it.</Text>
    </>
  )
}

function OpenErrorCallout() {
  const error = read(openError)
  if (!error) return null
  return (
    <Callout tone="danger" title={error.title}>
      {error.message}
    </Callout>
  )
}

export function Connections() {
  const list = read(connections)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={3}>Connections</Heading>
        <IconButton
          icon="add"
          label="New connection"
          variant="ghost"
          onPress={() => openNewForm()}
        />
      </Row>
      <WorkspacePicker />
      {read(editError) ? (
        <Callout tone="danger" title="Could not open the connection">
          {read(editError)}
        </Callout>
      ) : null}
      <OpenErrorCallout />
      {list.status === 'loading' ? <Skeleton lines={2} label="Loading connections" /> : null}
      {list.status === 'error' ? (
        <Callout tone="danger" title="Could not load connections">
          {list.error}
        </Callout>
      ) : null}
      {list.status === 'loaded' ? (
        <ConnectionList entries={[...list.value.saved, ...list.value.worktrees]} />
      ) : null}
    </Stack>
  )
}

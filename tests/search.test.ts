import { expect, it } from 'vitest'
import { countSaved, ok, refused, testEnv } from './helpers.js'

interface Result {
  type: string
  id: string
  title: string
  excerpt: string
}
const find = async (query: string, limit?: number) =>
  (await ok<{ results: Result[] }>('search', { query, limit })).results
const titles = async (query: string) => (await find(query)).map(({ title }) => title).sort()

it('finds notes, widgets and dashboards that contain every word', async () => {
  await ok('notes_add', { text: 'Buy oat milk\nand “good” bread' })
  await ok('notes_add', { text: 'Buy stamps' })
  await ok('dashboard_edit', { action: 'add', name: 'Milk round' })
  const items = [{ text: 'Milk the cow' }]
  await ok('widgets_add', { widgets: [{ type: 'list', title: 'Farm', settings: { items } }] })

  expect((await find('MILK')).map(({ type }) => type).sort()).toEqual([
    'dashboard',
    'note',
    'widget',
  ])
  expect(await titles('bread buy')).toEqual(['Buy oat milk and “good” bread'])
  expect(await titles('“good”')).toHaveLength(1)
  expect(await find('milk', 1)).toHaveLength(1)
  expect((await find('cow'))[0]).toMatchObject({ title: 'Farm', excerpt: 'Milk the cow' })
})

it('treats wildcards as text and ignores the names of settings', async () => {
  await ok('notes_add', { text: '50% done' })
  await ok('widgets_add', { widgets: [{ type: 'text', settings: { text: 'hello' } }] })
  expect(await titles('0%')).toEqual(['50% done'])
  expect(await titles('h_llo')).toEqual([])
  expect(await titles('settings')).toEqual([])
  expect(await titles('text')).toEqual([])
})

it('leaves out the trash, and widgets on a dashboard in the trash', async () => {
  const { note } = await ok<{ note: { id: string } }>('notes_add', { text: 'secret plan' })
  const { dashboard } = await ok<{ dashboard: { id: string } }>('dashboard_edit', {
    action: 'add',
    name: 'Old',
  })
  const widgets = [{ type: 'text', settings: { text: 'secret widget' } }]
  await ok('widgets_add', { dashboard: dashboard.id, widgets })
  expect(await titles('secret')).toHaveLength(2)
  await ok('notes_organise', { action: 'delete', notes: [note.id] })
  await ok('dashboard_edit', { action: 'delete', id: dashboard.id, version: 1 })
  expect(await titles('secret')).toEqual([])
})

it('refuses an empty search or too many words', async () => {
  await refused('search', { query: '  ' }, 400, /./)
  await refused('search', { query: 'a b c d e f g h i' }, 400, /up to 8 words/)
})

it('checks a dry run as strictly as a real change', async () => {
  const { note } = await ok<{ note: { id: string } }>('notes_add', { text: 'One' })
  const saved = await countSaved()
  const edit = { id: note.id, text: 'Two', dryRun: true }
  expect(await ok('notes_update', { ...edit, version: 1 })).toMatchObject({
    dryRun: true,
    note: { text: 'Two', version: 2 },
  })
  expect(await countSaved()).toBe(saved)
  expect(await find('one')).toHaveLength(1)
  await refused('notes_update', { ...edit, version: 5 }, 409, /version 1/)
})

it('reads the whole of a result, unless it is in the trash', async () => {
  const text = `Long note ${'word '.repeat(100)}end`
  const { note } = await ok<{ note: { id: string } }>('notes_add', { text })
  const [found] = await find('end')
  const target = { type: found!.type, id: found!.id }
  expect(await ok('record_read', target)).toMatchObject({ id: note.id, version: 1, data: { text } })
  await refused('record_read', { ...target, type: 'poem' }, 404, /poem/)
  await refused('record_read', { ...target, id: 'nope' }, 404, /no note/)
  await ok('notes_organise', { action: 'delete', notes: [note.id] })
  await refused('record_read', target, 404, /trash/)
})

it('keeps search_index consistent across update, trash, restore, undo, and erase', async () => {
  const { note, activityId: addActivity } = await ok<{
    note: { id: string; version: number }
    activityId: string
  }>('notes_add', { text: 'alpha original' })
  expect(await titles('alpha')).toEqual(['alpha original'])

  // Update
  const { note: updated, activityId: updateActivity } = await ok<{
    note: { id: string; version: number }
    activityId: string
  }>('notes_update', { id: note.id, version: note.version, text: 'beta revised' })
  expect(await titles('alpha')).toEqual([])
  expect(await titles('beta')).toEqual(['beta revised'])

  // Undo update
  await ok('undo', { activityId: updateActivity })
  expect(await titles('alpha')).toEqual(['alpha original'])
  expect(await titles('beta')).toEqual([])

  // Trash & restore
  await ok('notes_organise', { action: 'delete', notes: [note.id] })
  expect(await titles('alpha')).toEqual([])
  await ok('trash_restore', { type: 'note', id: note.id })
  expect(await titles('alpha')).toEqual(['alpha original'])

  // Trash & permanently erase
  await ok('notes_organise', { action: 'delete', notes: [note.id] })
  await ok('trash_erase', { items: [{ type: 'note', id: note.id }] })
  const remaining = await testEnv.DB.prepare(
    `SELECT COUNT(*) AS total FROM search_index WHERE record_type = 'note' AND record_id = ?1`,
  )
    .bind(note.id)
    .first<number>('total')
  expect(remaining).toBe(0)

  // Undo of create hides record from search
  const { note: note2, activityId: add2 } = await ok<{
    note: { id: string }
    activityId: string
  }>('notes_add', { text: 'gamma temporary' })
  expect(await titles('gamma')).toEqual(['gamma temporary'])
  await ok('undo', { activityId: add2 })
  expect(await titles('gamma')).toEqual([])
  expect(addActivity).toBeTruthy()
  expect(note2.id).toBeTruthy()
})

it('hides widgets on trashed dashboards, restores them on dashboard restore, and cleans them up on dashboard erase', async () => {
  const { dashboard } = await ok<{ dashboard: { id: string; version: number } }>('dashboard_edit', {
    action: 'add',
    name: 'Project Board',
  })
  const { widgets } = await ok<{ widgets: { id: string }[] }>('widgets_add', {
    dashboard: dashboard.id,
    widgets: [{ type: 'text', title: 'Status', settings: { text: 'quantum launch widget' } }],
  })
  expect(await titles('quantum')).toEqual(['Status'])

  // Trash dashboard -> hides its widgets
  await ok('dashboard_edit', { action: 'delete', id: dashboard.id, version: dashboard.version })
  expect(await titles('quantum')).toEqual([])

  // Restore dashboard -> widgets become searchable again
  await ok('trash_restore', { type: 'dashboard', id: dashboard.id })
  expect(await titles('quantum')).toEqual(['Status'])

  // Trash dashboard again and permanently erase it -> widget index row is deleted
  const latest = await ok<{ version: number }>('record_read', {
    type: 'dashboard',
    id: dashboard.id,
  })
  await ok('dashboard_edit', { action: 'delete', id: dashboard.id, version: latest.version })
  await ok('trash_erase', { items: [{ type: 'dashboard', id: dashboard.id }] })

  const leftover = await testEnv.DB.prepare(
    `SELECT COUNT(*) AS total FROM search_index WHERE record_type = 'widget' AND record_id = ?1`,
  )
    .bind(widgets[0]!.id)
    .first<number>('total')
  expect(leftover).toBe(0)
})

it('handles short tokens, FTS5 operators, quotes, Unicode case, and emoji', async () => {
  await ok('notes_add', { text: 'École de musique' })
  await ok('notes_add', { text: 'Say "hello" AND (world)* a:b' })
  await ok('notes_add', { text: 'Party 🎉a tonight' })
  await ok('notes_add', { text: '50% done today' })

  expect(await titles('école')).toEqual(['École de musique'])
  expect(await titles('ÉCOLE')).toEqual(['École de musique'])
  expect(await titles('"hello"')).toEqual(['Say "hello" AND (world)* a:b'])
  expect(await titles('AND (world)*')).toEqual(['Say "hello" AND (world)* a:b'])
  expect(await titles('a:b')).toEqual(['Say "hello" AND (world)* a:b'])
  expect(await titles('🎉a')).toEqual(['Party 🎉a tonight'])
  expect(await titles('0% today')).toEqual(['50% done today'])
})

it('excludes notSearched: [$] tables and supports note-only types filtering in one index query', async () => {
  const { note: target } = await ok<{ note: { id: string } }>('notes_add', { text: 'Target page' })
  await ok('notes_add', { text: `Links to #/notes/${target.id}`, tags: ['secret-tag-name'] })
  await ok('widgets_add', {
    widgets: [{ type: 'text', title: 'Backlink widget', settings: { text: `#/notes/${target.id}` } }],
  })

  // notSearched: ['$'] types are never indexed in search_index
  const indexedExcluded = await testEnv.DB.prepare(
    `SELECT COUNT(*) AS total FROM search_index
     WHERE record_type IN ('check-in', 'task column', 'task category', 'note tag', 'note order', 'settings', 'agent_email', 'comment')`,
  ).first<number>('total')
  expect(indexedExcluded).toBe(0)

  // Note tag name is not searched
  expect(await titles('secret-tag-name')).toEqual([])

  // Trace D1 queries for global search and note-only (<LinksHere>) search
  const { search } = await import('../src/worker/commands/search.js')
  const searchCmd = search as unknown as import('../src/worker/commands/define.js').ReadCommand
  const tablesTouched: string[] = []
  let statementCalls = 0
  let batchCalls = 0

  const trackSql = (sql: string) => {
    for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)/gi)) {
      const name = match[1]!.toLowerCase()
      if (name !== 'json_each') tablesTouched.push(name)
    }
  }
  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
    Object.assign(
      new Proxy(stmt, {
        get(t, prop, r) {
          if (prop === 'bind') return (...v: unknown[]) => wrapStmt(t.bind(...v), sql)
          if (prop === 'all' || prop === 'first' || prop === 'run') {
            return (...a: unknown[]) => {
              statementCalls++
              trackSql(sql)
              return (t[prop] as (...x: unknown[]) => unknown)(...a)
            }
          }
          return Reflect.get(t, prop, r)
        },
      }),
      { __raw: stmt, __sql: sql },
    )
  const dbProxy = new Proxy(testEnv.DB, {
    get(t, prop, r) {
      if (prop === 'prepare') return (sql: string) => wrapStmt(t.prepare(sql), sql)
      if (prop === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          batchCalls++
          const raw = stmts.map((s) => {
            const meta = s as unknown as { __raw?: D1PreparedStatement; __sql?: string }
            if (meta.__sql) trackSql(meta.__sql)
            return meta.__raw ?? s
          })
          return t.batch(raw)
        }
      }
      return Reflect.get(t, prop, r)
    },
  })

  // Note-only search (used by <LinksHere>)
  const noteOnly = (await searchCmd.run(
    searchCmd.input.parse({ query: `#/notes/${target.id}`, limit: 20, types: ['note'] }),
    { db: dbProxy, files: null, now: new Date().toISOString(), byOwner: true },
  )) as { results: Result[] }

  expect(noteOnly.results).toHaveLength(1)
  expect(noteOnly.results[0]!.type).toBe('note')
  // 1 settings read + 1 search_index lookup + 1 batched fetch of matched notes
  expect(statementCalls).toBe(2)
  expect(batchCalls).toBe(1)
  expect(new Set(tablesTouched)).toEqual(new Set(['settings', 'search_index', 'search_index_fts', 'notes']))

  // Global search with no matches does 0 batched fetches and never touches any record table
  tablesTouched.length = 0
  statementCalls = 0
  batchCalls = 0
  const empty = (await searchCmd.run(
    searchCmd.input.parse({ query: 'nonexistent-xyz-token', limit: 20 }),
    { db: dbProxy, files: null, now: new Date().toISOString(), byOwner: true },
  )) as { results: Result[] }
  expect(empty.results).toEqual([])
  expect(statementCalls).toBe(2)
  expect(batchCalls).toBe(0)
  expect(new Set(tablesTouched)).toEqual(new Set(['settings', 'search_index', 'search_index_fts']))
})

it('respects modulesOff when searching', async () => {
  await ok('notes_add', { text: 'flamingo note' })
  await ok('dashboard_edit', { action: 'add', name: 'Flamingo board' })
  expect(await titles('flamingo')).toEqual(['Flamingo board', 'flamingo note'])

  await ok('settings_update', { version: 1, modulesOff: ['notes'] })
  expect(await titles('flamingo')).toEqual(['Flamingo board'])
})

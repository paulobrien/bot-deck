import { applyD1Migrations } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { command, testEnv } from './helpers.js'

it('keeps the notes and activity a Release 0 deck already has', async () => {
  const { DB: db, TEST_MIGRATIONS: migrations } = testEnv
  await db.exec(
    'DROP TABLE search_index_fts; DROP TABLE search_index; DROP TABLE comments; DROP TABLE changes; DROP TABLE activity; DROP TABLE notes; DROP TABLE note_tags; DROP TABLE note_orders; DROP TABLE settings; DROP TABLE widgets; DROP TABLE dashboards; DROP TABLE themes; DROP TABLE tasks; DROP TABLE task_columns; DROP TABLE task_categories; DROP TABLE habits; DROP TABLE habit_check_ins; DROP TABLE tracked_items; DROP TABLE images; DROP TABLE calendar_events; DROP TABLE calendar_feeds; DROP TABLE calendar_sources; DROP TABLE live_sources; DROP TABLE live_secrets; DROP TABLE live_replies; DROP TABLE live_samples; DROP TABLE agent_email; DROP TABLE d1_migrations;',
  )
  await applyD1Migrations(db, migrations.slice(0, 1))

  const actor = JSON.stringify({ subject: 's', name: 'owner', via: 'mcp', client: 'agent 1' })
  const add = (id: string, kind: string, data: object, at: string) =>
    db
      .prepare(
        'INSERT INTO records (id, kind, data, actor, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)',
      )
      .bind(id, kind, JSON.stringify(data), actor, at)
      .run()
  for (const n of [1, 2]) {
    const at = `2026-12-2${n}T10:00:00.000Z`
    await add(`note-${n}`, 'note', { text: `Note ${n}` }, at)
    const log = { command: 'notes_add', targetId: `note-${n}`, summary: 'Added a note' }
    await add(`log-${n}`, 'activity', log, at)
  }
  await applyD1Migrations(db, migrations)

  // Backfilled live notes are immediately searchable after upgrading.
  expect(await (await command('search', { query: 'Note 2' })).json()).toMatchObject({
    results: [{ type: 'note', id: 'note-2', title: 'Note 2' }],
  })

  const by = { name: 'owner', via: 'mcp', client: 'agent 1' }
  expect(await (await command('notes_list', {})).json()).toMatchObject({
    noteCount: 2,
    notes: [
      {
        id: 'note-2',
        text: 'Note 2',
        version: 1,
        createdAt: '2026-12-22T10:00:00.000Z',
        createdBy: by,
      },
      { id: 'note-1', text: 'Note 1' },
    ],
  })
  expect(await (await command('activity_list', {})).json()).toMatchObject({
    activity: [
      { id: 'log-2', by, canUndo: true, changes: [{ id: 'note-2', title: 'Note 2' }] },
      { id: 'log-1', canUndo: true },
    ],
  })

  // Old notes can be undone like new ones.
  expect((await command('undo', { activityId: 'log-1' })).status).toBe(200)
  expect(await (await command('deck_overview', {})).json()).toMatchObject({
    dashboards: [
      { id: 'home', name: 'Home', widgets: [{ type: 'notes', settings: { count: 5 } }] },
    ],
    settings: { appearance: 'system', theme: 'fun' },
    modules: { notes: { noteCount: 1 } },
    trashCount: 1,
  })
})

it('takes the titles of items out of the log of old emails, and changes nothing else', async () => {
  const { DB: db, TEST_MIGRATIONS: migrations } = testEnv
  const actor = JSON.stringify({ subject: 's', name: 'owner', via: 'ui', client: null })
  const entries = [
    ['agent_email_send', 'Emailed Muse about Boiler service', 'Emailed Muse'],
    ['agent_email_send', 'Emailed the agent about What it is about today', 'Emailed the agent'],
    ['agent_email_send', 'Emailed Muse', 'Emailed Muse'],
    ['notes_add', 'Emailed Muse about this', 'Emailed Muse about this'],
  ] as const
  for (const [at, [command, summary]] of entries.entries()) {
    await db
      .prepare(
        'INSERT INTO activity (id, command, summary, actor, created_at) VALUES (?1, ?2, ?3, ?4, ?5)',
      )
      .bind(`email-${at}`, command, summary, actor, '2026-12-20T10:00:00.000Z')
      .run()
  }
  const { queries } = migrations.find(({ name }) => name === '0019_email_titles.sql')!
  for (const query of queries) await db.prepare(query).run()
  const { results } = await db
    .prepare("SELECT summary FROM activity WHERE id LIKE 'email-%' ORDER BY seq")
    .all<{ summary: string }>()
  expect(results.map(({ summary }) => summary)).toEqual(entries.map(([, , after]) => after))
})

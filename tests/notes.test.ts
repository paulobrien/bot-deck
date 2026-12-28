import { describe, expect, it } from 'vitest'
import { blocksOf, editBlocks } from '../src/modules/notes/blocks.js'
import { readNotes } from '../src/modules/notes/commands.js'
import { fileName, readFile, writeFile } from '../src/modules/notes/files.js'
import { MAX_DEPTH } from '../src/modules/notes/limits.js'
import { readTags, Tags } from '../src/modules/notes/tags.js'
import { Draft } from '../src/worker/commands/store.js'
import { command, refused, testEnv } from './helpers.js'

const run = async (name: string, input: object): Promise<any> => (await command(name, input)).json()
const add = async (input: object) => (await run('notes_add', input)).note

describe('pages', () => {
  it('keeps a quick note as only its text', async () => {
    const note = await add({ text: 'Shopping\nMilk' })
    expect(note).toMatchObject({
      title: '',
      text: 'Shopping\nMilk',
      parent: null,
      icon: '',
      cover: null,
    })
    const { pages } = await run('notes_list', { outline: true })
    expect(pages).toMatchObject([{ id: note.id, title: 'Shopping', parent: null }])
    expect(pages[0]).not.toHaveProperty('text')
  })

  it('uses the heading that a new note starts with as its title, if it has none', async () => {
    const file = { text: '# SOUL.md\n\n_Hello_\n\n# Next' }
    const lifted = { title: 'SOUL.md', text: '_Hello_\n\n# Next' }
    expect(await add(file)).toMatchObject(lifted)
    expect(await add({ ...file, title: '' })).toMatchObject(lifted)
    expect(await add({ text: '# Only this' })).toMatchObject({ title: 'Only this', text: '' })
    for (const text of ['## Smaller\nx', 'First\n\n# Later', '#tag']) {
      expect(await add({ text })).toMatchObject({ title: '', text })
    }
    const long = `# ${'x'.repeat(300)}`
    expect((await add({ text: long })).text).toBe(long)
  })

  it('leaves the heading where it is in every other case', async () => {
    const text = '# SOUL.md\n\nHello'
    expect(await add({ text, title: 'Mine' })).toMatchObject({ title: 'Mine', text })
    // The page saves while someone is still typing.
    const typed = await add({ text, title: '', autosave: true })
    expect(typed).toMatchObject({ title: '', text })
    expect(await add({ text, daily: '2026-07-03' })).toMatchObject({ text })
    const { note } = await run('notes_update', { id: typed.id, version: 1, text: `${text}!` })
    expect(note).toMatchObject({ title: '', text: `${text}!` })
  })

  it('puts pages inside pages, and refuses a circle', async () => {
    const top = await add({ title: 'Trips' })
    const inside = await add({ title: 'Rome', parent: top.id, icon: '✈️' })
    const deeper = await add({ title: 'Packing', parent: inside.id, icon: 'list' })
    const { pages } = await run('notes_list', { outline: true })
    expect(pages.map((page: any) => [page.title, page.parent])).toEqual([
      ['Packing', inside.id],
      ['Rome', top.id],
      ['Trips', null],
    ])
    for (const parent of [top.id, deeper.id]) {
      const { error } = await run('notes_update', { id: top.id, version: 1, parent })
      expect(error.message).toContain('inside itself')
    }
    const missing = await command('notes_add', { title: 'x', parent: 'nowhere' })
    expect(missing.status).toBe(404)
  })

  it('stops pages going too deep', async () => {
    let parent: string | null = null
    for (let depth = 0; depth < 10; depth++) parent = (await add({ title: 'x', parent })).id
    expect((await command('notes_add', { title: 'x', parent })).status).toBe(409)
  })

  it('counts the pages inside one that moves', async () => {
    const chain = async (length: number) => {
      const ids: string[] = []
      for (let depth = 0; depth < length; depth++) {
        ids.push((await add({ title: 'x', parent: ids.at(-1) ?? null })).id)
      }
      return ids
    }
    const [six, five, four] = [await chain(6), await chain(5), await chain(4)]
    const move = (id: string) => command('notes_update', { id, version: 1, parent: six.at(-1) })
    expect((await move(five[0]!)).status).toBe(409)
    expect((await move(four[0]!)).status).toBe(200)
  })

  it('takes only the id of a picture as a cover', async () => {
    await refused(
      'notes_add',
      { title: 'x', cover: '../../cdn-cgi/access/logout' },
      400,
      /images_list/,
    )
  })

  it('deletes the pages inside too, and one undo restores them', async () => {
    const top = await add({ title: 'Trips' })
    const inside = await add({ title: 'Rome', parent: top.id })
    await add({ title: 'Packing', parent: inside.id })
    await add({ title: 'Other' })
    const { changed, activityId } = await run('notes_organise', {
      action: 'delete',
      notes: [top.id],
    })
    expect(changed).toBe(3)
    expect((await run('notes_list', {})).noteCount).toBe(1)
    await run('undo', { activityId })
    expect((await run('notes_list', {})).noteCount).toBe(4)
  })

  it('shows a restored page at the top if the one around it is still deleted', async () => {
    const top = await add({ title: 'Trips' })
    const inside = await add({ title: 'Rome', parent: top.id })
    await run('notes_organise', { action: 'delete', notes: [top.id] })
    await run('trash_restore', { type: 'note', id: inside.id })
    const { pages } = await run('notes_list', { outline: true })
    expect(pages).toMatchObject([{ title: 'Rome', parent: null }])
    // It can still be edited, though the page it names has gone.
    const edited = await run('notes_update', { id: inside.id, version: 3, text: 'Hot' })
    expect(edited.note.text).toBe('Hot')
  })

  it('needs a title or text, and a real icon', async () => {
    expect((await command('notes_add', { icon: '⭐' })).status).toBe(400)
    expect((await command('notes_add', { title: 'x', icon: 'hello' })).status).toBe(400)
    expect((await command('notes_add', { title: 'x', icon: 'chef-hat' })).status).toBe(200)
    const note = await add({ text: 'x' })
    const emptied = await command('notes_update', { id: note.id, version: 1, text: '' })
    expect(emptied.status).toBe(400)
  })

  it('finds the notes that link to one', async () => {
    const note = await add({ title: 'Rome' })
    await add({ text: `See [Rome](#/notes/${note.id}).` })
    const { results } = await run('search', { query: `#/notes/${note.id}` })
    expect(results).toHaveLength(1)
  })
})

describe('organising', () => {
  const organise = (input: object) => run('notes_organise', { action: 'change', ...input })
  const read = async (id: string) => (await run('notes_list', { id })).notes[0]
  const outline = async () => run('notes_list', { outline: true })
  const titles = async (input: object) =>
    (await run('notes_list', { sort: 'title', ...input })).notes.map((note: any) => note.title)

  it('creates tags as they are used, and matches them whatever their case', async () => {
    const note = await add({ title: 'A', tags: ['#Work/Clients', 'home'] })
    expect(note.tags).toEqual(['home', 'Work/Clients'])
    const other = await add({ title: 'B', tags: ['work / clients'] })
    expect(other.tags).toEqual(['Work/Clients'])
    const { tags } = await outline()
    expect(tags.map(({ path, count }: any) => [path, count])).toEqual([
      ['home', 1],
      ['Work', 2],
      ['Work/Clients', 2],
    ])
    expect((await command('notes_add', { title: 'x', tags: ['a//b'] })).status).toBe(400)
  })

  it('never makes the same tag twice, even for two at once', async () => {
    const answers = await Promise.all(
      ['A', 'B', 'C'].map((title) => command('notes_add', { title, tags: ['New'] })),
    )
    expect(answers.map(({ status }) => status)).toContain(200)
    for (const { status } of answers) expect([200, 409]).toContain(status)
    expect((await outline()).tags).toHaveLength(1)
  })

  it('sorts many notes at once, and one undo reverses it', async () => {
    const notes: any[] = []
    for (const title of ['A', 'B', 'C']) notes.push(await add({ title, tags: ['old'] }))
    const ids = notes.map(({ id }) => id)
    const { changed, activityId } = await organise({
      notes: ids,
      addTags: ['work/clients'],
      removeTags: ['old', 'never'],
      favourite: true,
    })
    expect(changed).toBe(3)
    expect(await read(ids[0])).toMatchObject({ tags: ['work/clients'], favourite: true })
    expect(await titles({ tag: 'work' })).toEqual(['A', 'B', 'C'])
    expect(await titles({ favourites: true, query: 'b' })).toEqual(['B'])
    await run('undo', { activityId })
    expect(await read(ids[0])).toMatchObject({ tags: ['old'], favourite: false })
  })

  it('renames a tag without touching its notes, and brings a deleted one back', async () => {
    const note = await add({ title: 'A', tags: ['work/clients'] })
    const edit = { action: 'edit_tag', tag: 'work', newPath: 'jobs/paid', colour: 'teal' }
    expect((await organise(edit)).tag).toBe('jobs/paid')
    expect(await read(note.id)).toMatchObject({ version: 1, tags: ['jobs/paid/clients'] })
    const { activityId } = await organise({ action: 'delete_tag', tag: 'jobs' })
    expect(await read(note.id)).toMatchObject({ version: 1, tags: [] })
    await run('undo', { activityId })
    expect(await read(note.id)).toMatchObject({ tags: ['jobs/paid/clients'] })

    const inside = { action: 'edit_tag', tag: 'jobs', newPath: 'jobs/paid/x' }
    await refused('notes_organise', inside, 409, /inside itself/)
    await add({ title: 'B', tags: ['home'] })
    const taken = { action: 'edit_tag', tag: 'home', newPath: 'Jobs' }
    await refused('notes_organise', taken, 409, /already a tag/)
  })

  it('leaves the archive out, with what is inside it', async () => {
    const top = await add({ title: 'Old trip', tags: ['travel'] })
    await add({ title: 'Packing', parent: top.id })
    await add({ title: 'Now' })
    await organise({ notes: [top.id], archived: true })
    expect(await titles({})).toEqual(['Now'])
    expect(await titles({ archived: true })).toEqual(['Old trip', 'Packing'])
    expect((await outline()).tags).toMatchObject([{ path: 'travel', count: 0 }])
    expect((await run('deck_overview', {})).modules.notes).toMatchObject({ noteCount: 3 })
  })

  it('keeps an order made by hand, as one change', async () => {
    const [a, b, c, d] = await Promise.all(['A', 'B', 'C', 'D'].map((title) => add({ title })))
    const order = async () =>
      (await outline()).pages.filter((page: any) => !page.parent).map((page: any) => page.title)
    const { changed, activityId } = await organise({ notes: [c.id], before: a.id })
    expect(changed).toBe(0)
    expect(await order()).toEqual(['C', 'A', 'B', 'D'])
    await run('undo', { activityId })
    expect(await order()).toEqual(['A', 'B', 'C', 'D'])
    expect((await run('trash_list', {})).items).toEqual([])
    await organise({ notes: [a.id, b.id], before: null })
    expect(await order()).toEqual(['C', 'D', 'A', 'B'])
    // One added later has no place yet, so it comes last.
    await add({ title: 'AA' })
    expect(await order()).toEqual(['C', 'D', 'A', 'B', 'AA'])

    await organise({ notes: [d.id, b.id], parent: c.id, before: null })
    expect(await order()).toEqual(['C', 'A', 'AA'])
    await refused(
      'notes_organise',
      { action: 'change', notes: [c.id], parent: b.id },
      409,
      /itself/,
    )
    const apart = { action: 'change', notes: [a.id, b.id], before: null }
    await refused('notes_organise', apart, 400, /different places/)
  })

  it('handles a hundred notes in one go', async () => {
    const top = await add({ title: 'Top' })
    const statement = testEnv.DB.prepare(
      `INSERT INTO notes (id, data, version, created_at, created_by, updated_at, updated_by)
       SELECT 'n' || value, json_object('text', 'x', 'title', 'N' || value, 'parent', ?1), 1,
         '2026-01-01', '{"name":"a","via":"ui","client":null}', '2026-01-01',
         '{"name":"a","via":"ui","client":null}' FROM json_each(?2)`,
    )
    const numbers = Array.from({ length: 200 }, (_, index) => index)
    await statement.bind(top.id, JSON.stringify(numbers)).run()
    const notes = numbers.slice(0, 100).map((number) => `n${number}`)
    expect((await organise({ notes, addTags: ['many'] })).changed).toBe(100)
    const { changed, activityId } = await organise({ action: 'delete', notes: [top.id] })
    expect(changed).toBe(201)
    await run('undo', { activityId })
    expect((await run('notes_list', { tag: 'many' })).found).toBe(100)
  })
})

describe('blocks', () => {
  const TEXT = '# Trip\n\nFirst.\n\n- a\n- b\n\nFirst.\n\n```\nx\n\ny\n```'

  it('gives each block an id that stays while others change', () => {
    const blocks = blocksOf(TEXT)
    expect(blocks.map(({ text }) => text)).toEqual([
      '# Trip',
      'First.',
      '- a\n- b',
      'First.',
      '```\nx\n\ny\n```',
    ])
    expect(new Set(blocks.map(({ id }) => id)).size).toBe(5)
    const list = blocks[2]!
    const changed = editBlocks(TEXT, [{ action: 'replace', block: blocks[0]!.id, text: '# Rome' }])
    expect(blocksOf(changed)[2]).toEqual(list)
  })

  it('makes several edits against what was read', () => {
    const [heading, first, list] = blocksOf(TEXT)
    expect(
      editBlocks(TEXT, [
        { action: 'delete', block: first!.id },
        { action: 'insert', after: first!.id, text: 'One' },
        { action: 'insert', after: first!.id, text: 'Two' },
        { action: 'replace', block: list!.id, text: '- c' },
        { action: 'insert', after: 'start', text: 'Top' },
        { action: 'insert', text: 'End' },
        { action: 'replace', block: heading!.id, text: '# Rome' },
      ]),
    ).toBe('Top\n\n# Rome\n\nOne\n\nTwo\n\n- c\n\nFirst.\n\n```\nx\n\ny\n```\n\nEnd')
  })

  it('edits one block with the tool, and says what the blocks are now', async () => {
    const note = await add({ title: 'Trip', text: 'One\n\nTwo' })
    const { blocks } = await run('notes_list', { id: note.id })
    const edits = [{ action: 'replace', block: blocks[1].id, text: 'Three' }]
    const result = await run('notes_update', { id: note.id, version: 1, edits })
    expect(result.note).toMatchObject({ title: 'Trip', text: 'One\n\nThree' })
    expect(result.blocks.map(({ text }: any) => text)).toEqual(['One', 'Three'])
    const stale = await command('notes_update', { id: note.id, version: 2, edits })
    expect(stale.status).toBe(404)
    for (const bad of [[{ action: 'replace', text: 'x' }], [{ action: 'insert' }]]) {
      const refused = await command('notes_update', { id: note.id, version: 2, edits: bad })
      expect(refused.status).toBe(400)
    }
  })
})

describe('files', () => {
  it('reads back what it writes', () => {
    for (const note of [
      { title: 'Trip', text: '## Plans\n\n- a' },
      { title: 'C# notes', text: '' },
      { title: 'Trip', text: '# Another heading' },
    ]) {
      expect(readFile('x.md', writeFile(note))).toEqual(note)
    }
  })

  it('names a file without a heading after itself, and tidies names', () => {
    expect(readFile('My list.md', '\uFEFFMilk\r\nEggs\r\n')).toEqual({
      title: 'My list',
      text: 'Milk\nEggs',
    })
    expect(fileName('a/b: "c"?')).toBe('a b c.md')
    expect(fileName('..')).toBe('Note.md')
  })
})

describe('listing and tag indexing', () => {
  const actor = JSON.stringify({ name: 'owner', via: 'ui', client: null })
  const insertNote = (
    id: string,
    data: object,
    options: { createdAt?: string; updatedAt?: string; deletedAt?: string | null } = {},
  ) => {
    const createdAt = options.createdAt ?? '2026-01-01T00:00:00.000Z'
    const updatedAt = options.updatedAt ?? createdAt
    const deletedAt = options.deletedAt ?? null
    return testEnv.DB.prepare(
      `INSERT INTO notes (id, data, version, created_at, created_by, updated_at, updated_by, deleted_at)
       VALUES (?1, ?2, 1, ?3, ?4, ?5, ?4, ?6)`,
    )
      .bind(id, JSON.stringify(data), createdAt, actor, updatedAt, deletedAt)
      .run()
  }

  it('orders by changed, created, title (numeric + untitled), and daily with exact counts', async () => {
    await insertNote('n-10', { title: 'Note 10', text: 'alpha' }, { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-04T00:00:00.000Z' })
    await insertNote('n-2', { title: 'Note 2', text: 'beta' }, { createdAt: '2026-01-03T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' })
    await insertNote('n-u', { title: '', text: '**Note 1**\nsecond line' }, { createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z' })
    await insertNote('n-tpl', { title: 'Template', text: 't', template: 'template' }, { createdAt: '2026-01-05T00:00:00.000Z' })
    await insertNote('daily-2026-06-01', { title: 'June 1', text: 'day one' }, { createdAt: '2026-01-01T00:00:00.000Z' })
    await insertNote('daily-2026-06-10', { title: 'June 10', text: 'day ten' }, { createdAt: '2026-01-01T00:00:00.000Z' })
    await insertNote('daily-2026-13-01', { title: 'Bad month', text: 'invalid' }, { createdAt: '2026-01-01T00:00:00.000Z' })
    await insertNote('daily-2026-00-10', { title: 'Zero month', text: 'invalid' }, { createdAt: '2026-01-01T00:00:00.000Z' })

    const byChanged = await run('notes_list', { limit: 2, sort: 'changed' })
    expect(byChanged.noteCount).toBe(8)
    expect(byChanged.found).toBe(7)
    expect(byChanged.notes.map((n: any) => n.id)).toEqual(['n-10', 'n-u'])

    const byCreated = await run('notes_list', { limit: 2, sort: 'created' })
    expect(byCreated.found).toBe(7)
    expect(byCreated.notes.map((n: any) => n.id)).toEqual(['n-2', 'n-u'])

    const byTitle = await run('notes_list', { sort: 'title' })
    expect(byTitle.found).toBe(7)
    expect(byTitle.notes.map((n: any) => n.id)).toEqual([
      'daily-2026-13-01',
      'daily-2026-06-01',
      'daily-2026-06-10',
      'n-u',
      'n-2',
      'n-10',
      'daily-2026-00-10',
    ])

    const onlyTemplates = await run('notes_list', { templates: true })
    expect(onlyTemplates.found).toBe(1)
    expect(onlyTemplates.notes.map((n: any) => n.id)).toEqual(['n-tpl'])

    const onlyDaily = await run('notes_list', { daily: true, sort: 'title' })
    expect(onlyDaily.found).toBe(2)
    expect(onlyDaily.notes.map((n: any) => n.id)).toEqual(['daily-2026-06-10', 'daily-2026-06-01'])

    const searched = await run('notes_list', { query: 'alpha' })
    expect(searched.found).toBe(1)
    expect(searched.notes[0]).toMatchObject({ id: 'n-10', match: expect.stringContaining('alpha') })
  })

  it('computes inherited archive status up to MAX_DEPTH, handles cycles, and ignores trashed parents', async () => {
    // Chain of depth MAX_DEPTH + 1 below an archived root:
    // depth 0..MAX_DEPTH are archived; depth MAX_DEPTH + 1 is outside the bound.
    await insertNote('arch-0', { title: 'Root', text: 'r', archived: true })
    for (let depth = 1; depth <= MAX_DEPTH + 1; depth++) {
      await insertNote(`arch-${depth}`, { title: `D${depth}`, text: 'x', parent: `arch-${depth - 1}` })
    }
    // Cycle between an archived node and a child must not loop forever.
    await insertNote('cyc-a', { title: 'CycA', text: 'x', parent: 'cyc-b', archived: true })
    await insertNote('cyc-b', { title: 'CycB', text: 'x', parent: 'cyc-a' })
    // Live child of a trashed archived parent is NOT archived.
    await insertNote('trashed-parent', { title: 'Gone', text: 'x', archived: true }, { deletedAt: '2026-01-02T00:00:00.000Z' })
    await insertNote('orphan-child', { title: 'Orphan', text: 'x', parent: 'trashed-parent' })
    // Archived template appears when archived: true regardless of templates flag.
    await insertNote('arch-tpl', { title: 'OldTpl', text: 'x', archived: true, template: 'template' })

    const archived = await run('notes_list', { archived: true, limit: 50 })
    const archivedIds = new Set(archived.notes.map((n: any) => n.id))
    for (let depth = 0; depth <= MAX_DEPTH; depth++) expect(archivedIds.has(`arch-${depth}`)).toBe(true)
    expect(archivedIds.has(`arch-${MAX_DEPTH + 1}`)).toBe(false)
    expect(archivedIds.has('cyc-a')).toBe(true)
    expect(archivedIds.has('cyc-b')).toBe(true)
    expect(archivedIds.has('arch-tpl')).toBe(true)
    expect(archivedIds.has('orphan-child')).toBe(false)

    const live = await run('notes_list', { archived: false, limit: 50 })
    const liveIds = new Set(live.notes.map((n: any) => n.id))
    expect(liveIds.has(`arch-${MAX_DEPTH + 1}`)).toBe(true)
    expect(liveIds.has('orphan-child')).toBe(true)
    expect(liveIds.has('arch-0')).toBe(false)
    expect(liveIds.has('arch-1')).toBe(false)
    expect(liveIds.has('cyc-b')).toBe(false)
  })

  it('rejects unknown tags and does not query note_orders during readNotes', async () => {
    await add({ title: 'Tagged', tags: ['work/clients'] })
    await refused('notes_list', { tag: 'missing' }, 404, /no tag/)

    const queries: string[] = []
    const db = new Proxy(testEnv.DB, {
      get(target: any, key) {
        if (key === 'prepare') {
          return (sql: string) => {
            queries.push(sql)
            return target.prepare(sql)
          }
        }
        return target[key].bind(target)
      },
    }) as D1Database
    const tags = await readTags(testEnv.DB)
    const result = await readNotes(db, { limit: 20, tag: 'work' }, tags)
    expect(result.found).toBe(1)
    expect(queries.some((sql) => sql.includes('note_orders'))).toBe(false)
  })

  it('keeps Tags.within consistent across ensure, edit, and remove', () => {
    const tags = new Tags([])
    const draft = new Draft(
      { subject: 'owner-id', name: 'owner', via: 'ui', client: null },
      '2026-01-01T00:00:00.000Z',
    )
    const root = tags.ensure(draft, 'work')
    const sub = tags.ensure(draft, 'work/clients')
    const leaf = tags.ensure(draft, 'work/clients/acme')
    const other = tags.ensure(draft, 'personal')

    expect(tags.within(root.id)).toEqual(new Set([root.id, sub.id, leaf.id]))
    expect(tags.within(other.id)).toEqual(new Set([other.id]))

    // Move work/clients under personal
    tags.edit(draft, 'work/clients', 'personal/clients')
    expect(tags.within(root.id)).toEqual(new Set([root.id]))
    expect(tags.within(other.id)).toEqual(new Set([other.id, sub.id, leaf.id]))

    // Remove personal/clients (and acme inside it)
    const removed = tags.remove(draft, 'personal/clients')
    expect(removed).toBe(2)
    expect(tags.within(other.id)).toEqual(new Set([other.id]))
    expect(tags.find('personal/clients/acme')).toBeUndefined()
  })

  it('uses partial SQLite indexes for notes listing and archived traversal', async () => {
    const planFor = async (sql: string) => {
      const { results } = await testEnv.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{
        detail: string
      }>()
      return results.map((r) => r.detail).join('\n')
    }
    const updatedPlan = await planFor(
      `SELECT * FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC, seq DESC LIMIT 20`,
    )
    expect(updatedPlan).toContain('notes_live_updated')

    const createdPlan = await planFor(
      `SELECT * FROM notes WHERE deleted_at IS NULL ORDER BY created_at DESC, seq DESC LIMIT 20`,
    )
    expect(createdPlan).toContain('notes_live_created')

    const archivedPlan = await planFor(
      `WITH RECURSIVE archived_notes(id, depth, path) AS (
        SELECT id, 0, char(31) || id || char(31)
        FROM notes
        WHERE deleted_at IS NULL AND data ->> 'archived' = 1
        UNION ALL
        SELECT child.id, archived_notes.depth + 1, archived_notes.path || child.id || char(31)
        FROM archived_notes
        CROSS JOIN notes AS child ON child.data ->> 'parent' = '' || archived_notes.id
        WHERE child.deleted_at IS NULL
          AND coalesce(child.data ->> 'archived', 0) = 0
          AND archived_notes.depth < ${MAX_DEPTH}
          AND instr(archived_notes.path, char(31) || child.id || char(31)) = 0
      )
      SELECT notes.* FROM notes
      WHERE notes.deleted_at IS NULL
        AND notes.id NOT IN (SELECT id FROM archived_notes)
        AND coalesce(notes.data ->> 'template', 'none') = 'none'
      ORDER BY notes.updated_at DESC, notes.seq DESC
      LIMIT 20`,
    )
    expect(archivedPlan).toContain('notes_live_archived')
    expect(archivedPlan).toContain('SEARCH child USING INDEX notes_parent')
    expect(archivedPlan).toContain('notes_live_updated')
  })
})

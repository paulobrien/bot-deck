import { expect, it } from 'vitest'
import { search } from '../src/worker/commands/search.js'
import type { ReadCommand } from '../src/worker/commands/define.js'
import { testEnv } from './helpers.js'

interface DbStats {
  queries: number
  batches: number
  rowsRead: number
  tables: Set<string>
}

function instrumentDb(db: D1Database): { db: D1Database; stats: DbStats; reset: () => void } {
  const stats: DbStats = { queries: 0, batches: 0, rowsRead: 0, tables: new Set() }
  const recordSql = (sql: string) => {
    for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)/gi)) {
      const name = match[1]!.toLowerCase()
      if (name !== 'json_tree' && name !== 'json_each') stats.tables.add(name)
    }
  }
  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy: D1PreparedStatement = new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === 'bind') {
          return (...values: unknown[]) => wrapStmt(target.bind(...values), sql)
        }
        if (prop === 'all' || prop === 'first' || prop === 'run' || prop === 'raw') {
          return async (...args: unknown[]) => {
            stats.queries++
            recordSql(sql)
            const res = await (target[prop] as (...a: unknown[]) => Promise<unknown>)(...args)
            if (res && typeof res === 'object' && 'meta' in res) {
              const meta = (res as { meta?: { rows_read?: number } }).meta
              stats.rowsRead += meta?.rows_read ?? 0
            }
            return res
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    return Object.assign(proxy, { __raw: stmt, __sql: sql })
  }

  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => wrapStmt(target.prepare(sql), sql)
      }
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          stats.batches++
          stats.queries++
          const raw = stmts.map((s) => {
            const meta = s as unknown as { __raw?: D1PreparedStatement; __sql?: string }
            if (meta.__sql) recordSql(meta.__sql)
            return meta.__raw ?? s
          })
          const results = await target.batch(raw)
          for (const res of results) {
            stats.rowsRead += res.meta?.rows_read ?? 0
          }
          return results
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })

  return {
    db: wrapped,
    stats,
    reset: () => {
      stats.queries = 0
      stats.batches = 0
      stats.rowsRead = 0
      stats.tables.clear()
    },
  }
}

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!
}

it('benchmarks global search and note backlinks on a populated workspace', async () => {
  const db = testEnv.DB
  const actor = JSON.stringify({ subject: 'u1', name: 'Owner', via: 'ui', client: null })
  const now = '2026-06-01T12:00:00.000Z'

  // Seed a populated workspace directly into D1 tables (and search_index if it exists)
  const stmts: D1PreparedStatement[] = []
  const targetNoteId = 'note-target-001'
  stmts.push(
    db
      .prepare(
        `INSERT INTO notes (id, data, version, created_at, created_by, updated_at, updated_by) VALUES (?1, ?2, 1, ?3, ?4, ?3, ?4)`,
      )
      .bind(targetNoteId, JSON.stringify({ text: 'Project Apollo architecture overview' }), now, actor),
  )

  for (let i = 0; i < 120; i++) {
    const linksToTarget = i < 4 ? ` See #/notes/${targetNoteId} for details.` : ''
    const keyword = i % 25 === 0 ? ' quarterly roadmap' : ''
    stmts.push(
      db
        .prepare(
          `INSERT INTO notes (id, data, version, created_at, created_by, updated_at, updated_by) VALUES (?1, ?2, 1, ?3, ?4, ?5, ?4)`,
        )
        .bind(
          `note-${i}`,
          JSON.stringify({
            text: `Note ${i}: Daily engineering log and meeting summary.${keyword}${linksToTarget}`,
          }),
          now,
          actor,
          `2026-06-01T12:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        ),
    )
  }
  for (let i = 0; i < 60; i++) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO tasks (id, data, version, created_at, created_by, updated_at, updated_by) VALUES (?1, ?2, 1, ?3, ?4, ?3, ?4)`,
        )
        .bind(
          `task-${i}`,
          JSON.stringify({
            title: `Task ${i}${i === 10 ? ' quarterly roadmap review' : ''}`,
            column: 'todo',
            notes: 'Follow up with team next week',
            category: null,
            due: null,
            priority: 'none',
            subtasks: [],
            repeat: null,
            order: i,
            completedAt: null,
            completedOn: null,
            repeated: null,
          }),
          now,
          actor,
        ),
    )
  }
  for (let i = 0; i < 30; i++) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO widgets (id, data, version, created_at, created_by, updated_at, updated_by) VALUES (?1, ?2, 1, ?3, ?4, ?3, ?4)`,
        )
        .bind(
          `widget-${i}`,
          JSON.stringify({
            type: 'text',
            dashboard: 'home',
            title: `Widget ${i}`,
            settings: { text: `Dashboard card content ${i}${i === 5 ? ' roadmap' : ''}` },
          }),
          now,
          actor,
        ),
    )
  }
  for (let i = 0; i < 200; i++) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO habit_check_ins (id, data, version, created_at, created_by, updated_at, updated_by) VALUES (?1, ?2, 1, ?3, ?4, ?3, ?4)`,
        )
        .bind(`checkin-${i}`, JSON.stringify({ habit: 'h1', date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, done: true }), now, actor),
    )
  }
  for (let i = 0; i < 30; i++) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO note_tags (id, data, version, created_at, created_by, updated_at, updated_by) VALUES (?1, ?2, 1, ?3, ?4, ?3, ?4)`,
        )
        .bind(`tag-${i}`, JSON.stringify({ name: `tag-${i}` }), now, actor),
    )
  }

  // Batch insert in chunks of 80
  for (let i = 0; i < stmts.length; i += 80) {
    await db.batch(stmts.slice(i, i + 80))
  }

  // Populate search_index for seeded live rows (mirrors migration backfill)
  await db.batch([
    db.prepare(
      `INSERT OR REPLACE INTO search_index (record_type, record_id, updated_at, text, container_id)
       SELECT 'note', id, updated_at, lower(data ->> 'text'), NULL FROM notes WHERE deleted_at IS NULL`,
    ),
    db.prepare(
      `INSERT OR REPLACE INTO search_index (record_type, record_id, updated_at, text, container_id)
       SELECT 'task', id, updated_at, lower(data ->> 'title') || char(10) || lower(data ->> 'notes'), NULL FROM tasks WHERE deleted_at IS NULL`,
    ),
    db.prepare(
      `INSERT OR REPLACE INTO search_index (record_type, record_id, updated_at, text, container_id)
       SELECT 'widget', id, updated_at, lower(data ->> 'title') || char(10) || lower(data ->> '$.settings.text'), COALESCE(data ->> 'dashboard', 'home') FROM widgets WHERE deleted_at IS NULL`,
    ),
  ])

  const searchCmd = search as unknown as ReadCommand
  const ctxBase = { files: null, now, byOwner: true }

  // Benchmark 1: Global search (3 warmup + 25 timed runs)
  const inst = instrumentDb(db)
  const searchLatencies: number[] = []
  let searchQueries = 0
  let searchRowsRead = 0
  let searchTables: string[] = []

  for (let run = -3; run < 25; run++) {
    inst.reset()
    const t0 = performance.now()
    const res = (await searchCmd.run(
      searchCmd.input.parse({ query: 'quarterly roadmap', limit: 20 }),
      { ...ctxBase, db: inst.db },
    )) as { results: unknown[] }
    const elapsed = performance.now() - t0
    expect(res.results.length).toBeGreaterThan(0)
    if (run >= 0) {
      searchLatencies.push(elapsed)
      if (run === 0) {
        searchQueries = inst.stats.queries
        searchRowsRead = inst.stats.rowsRead
        searchTables = [...inst.stats.tables].sort()
      }
    }
  }

  // Benchmark 2: Note backlinks (<LinksHere>) (3 warmup + 25 timed runs)
  const backlinkLatencies: number[] = []
  let backlinkQueries = 0
  let backlinkRowsRead = 0
  let backlinkTables: string[] = []

  for (let run = -3; run < 25; run++) {
    inst.reset()
    const t0 = performance.now()
    const res = (await searchCmd.run(
      searchCmd.input.parse({ query: `#/notes/${targetNoteId}`, limit: 20, types: ['note'] }),
      { ...ctxBase, db: inst.db },
    )) as { results: unknown[] }
    const elapsed = performance.now() - t0
    expect(res.results.length).toBe(4)
    if (run >= 0) {
      backlinkLatencies.push(elapsed)
      if (run === 0) {
        backlinkQueries = inst.stats.queries
        backlinkRowsRead = inst.stats.rowsRead
        backlinkTables = [...inst.stats.tables].sort()
      }
    }
  }

  // Assert post-fix query count and rows_read bounds vs 16-table scan baseline
  expect(searchQueries).toBeLessThanOrEqual(3)
  expect(searchRowsRead).toBeLessThan(100)
  expect(backlinkQueries).toBeLessThanOrEqual(3)
  expect(backlinkRowsRead).toBeLessThan(100)
  expect(backlinkTables).toEqual(['notes', 'search_index', 'search_index_fts', 'settings'])

  console.log(
    JSON.stringify(
      {
        phase: 'post-fix',
        globalSearch: {
          d1Queries: searchQueries,
          rowsRead: searchRowsRead,
          p95Ms: Number(p95(searchLatencies).toFixed(2)),
          tablesTouched: searchTables.length,
          tables: searchTables,
        },
        noteBacklinks: {
          d1Queries: backlinkQueries,
          rowsRead: backlinkRowsRead,
          p95Ms: Number(p95(backlinkLatencies).toFixed(2)),
          tablesTouched: backlinkTables.length,
          tables: backlinkTables,
        },
      },
      null,
      2,
    ),
  )
})

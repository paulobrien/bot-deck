import type { RecordType, StoredRecord } from './store.js'

/** Record types that are never indexed or returned by search. */
export const NOT_SEARCHED_TYPES = new Set(['settings', 'agent_email', 'comment'])

/** True if this record type is included in the unified search index. */
export function isSearchableType(type: Pick<RecordType, 'name' | 'notSearched'>): boolean {
  return !NOT_SEARCHED_TYPES.has(type.name) && !(type.notSearched?.includes('$') ?? false)
}

/**
 * Walks record JSON string values while skipping any path matching a prefix in `notSearched`.
 * Joins non-empty strings with `\n` (which cannot appear inside a search word) and lowercases
 * for consistent case-insensitive substring matching.
 */
export function extractSearchText(data: unknown, notSearched?: readonly string[]): string {
  const parts: string[] = []
  const skip = notSearched ?? []
  const visit = (value: unknown, path: string) => {
    if (skip.length > 0 && skip.some((prefix) => path.startsWith(prefix))) return
    if (typeof value === 'string') {
      if (value.length > 0) parts.push(value.toLowerCase())
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) visit(value[i], `${path}[${i}]`)
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
    }
  }
  visit(data, '$')
  return parts.join('\n')
}

/**
 * Produces the statement that keeps `search_index` (and via triggers `search_index_fts`) in sync
 * with a record write inside `Draft.commit`. Returns `null` for non-searchable record types.
 */
export function writeSearchIndex(
  db: D1Database,
  type: RecordType,
  record: StoredRecord,
): D1PreparedStatement | null {
  if (!isSearchableType(type)) return null
  if (record.deletedAt !== null) {
    return db
      .prepare('DELETE FROM search_index WHERE record_type = ?1 AND record_id = ?2')
      .bind(type.name, record.id)
  }
  const text = extractSearchText(record.data, type.notSearched)
  const containerId = type.visible && type.belongsTo ? type.belongsTo.of(record.data) : null
  return db
    .prepare(
      `INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (record_type, record_id) DO UPDATE SET
         updated_at = excluded.updated_at,
         text = excluded.text,
         container_id = excluded.container_id`,
    )
    .bind(type.name, record.id, record.updatedAt, text, containerId)
}

/**
 * SQLite's `lower` leaves non-ASCII capitals such as É unchanged during migration backfill, so
 * we match lowercase, title-case, and uppercase forms for non-ASCII words.
 */
export const formsOf = (word: string): string[] => {
  const lower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  const [first = '', ...rest] = word
  return [...new Set([word, lower(first.toUpperCase() + rest.join('')), lower(word.toUpperCase())])]
}

const ftsQuote = (term: string) => `"${term.replaceAll('"', '""')}"`

export interface SearchHit {
  record_type: string
  record_id: string
}

/**
 * Queries the unified search index in one D1 query.
 * Words with >= 3 Unicode code points use FTS5 `trigram` matching; 1-2 code point words use
 * `instr` against the pre-extracted `text` column.
 */
export async function querySearchIndex(
  db: D1Database,
  {
    types,
    words,
    limit,
  }: {
    types: readonly string[]
    words: readonly string[]
    limit?: number
  },
): Promise<SearchHit[]> {
  if (types.length === 0 || words.length === 0) return []

  const ftsWords = words.filter((word) => [...word].length >= 3)
  const shortWords = words.filter((word) => [...word].length < 3)

  const params: unknown[] = []
  const bind = (value: unknown) => `?${params.push(value)}`
  const where: string[] = []

  let from = 'search_index AS si'
  if (ftsWords.length > 0) {
    const matchExpr = ftsWords
      .map((word) => {
        const forms = formsOf(word).map(ftsQuote)
        return forms.length === 1 ? forms[0]! : `(${forms.join(' OR ')})`
      })
      .join(' AND ')
    from = 'search_index_fts JOIN search_index AS si ON si.rowid = search_index_fts.rowid'
    where.push(`search_index_fts MATCH ${bind(matchExpr)}`)
  }

  if (types.length === 1) {
    where.push(`si.record_type = ${bind(types[0]!)}`)
  } else {
    where.push(`si.record_type IN (${types.map((type) => bind(type)).join(', ')})`)
  }

  if (types.includes('widget')) {
    where.push(
      `(si.record_type <> 'widget' OR EXISTS (SELECT 1 FROM search_index AS d WHERE d.record_type = 'dashboard' AND d.record_id = si.container_id))`,
    )
  }

  for (const word of shortWords) {
    const tests = formsOf(word).map((form) => `instr(si.text, ${bind(form)}) > 0`)
    where.push(`(${tests.join(' OR ')})`)
  }

  const limitSql = limit !== undefined ? ` LIMIT ${bind(limit)}` : ''
  const sql = `SELECT si.record_type, si.record_id FROM ${from} WHERE ${where.join(' AND ')} ORDER BY si.updated_at DESC${limitSql}`
  const { results } = await db.prepare(sql).bind(...params).all<SearchHit>()
  return results
}

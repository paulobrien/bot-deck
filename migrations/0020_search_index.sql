-- Unified full-text search index across live searchable records, backed by FTS5 trigram.
CREATE TABLE search_index (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  text TEXT NOT NULL,
  container_id TEXT,
  UNIQUE (record_type, record_id)
);

CREATE INDEX search_index_updated ON search_index (updated_at DESC);
CREATE INDEX search_index_type_updated ON search_index (record_type, updated_at DESC);

CREATE VIRTUAL TABLE search_index_fts USING fts5(
  text,
  content='search_index',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER search_index_ai AFTER INSERT ON search_index BEGIN
  INSERT INTO search_index_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TRIGGER search_index_ad AFTER DELETE ON search_index BEGIN
  INSERT INTO search_index_fts(search_index_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;

CREATE TRIGGER search_index_au AFTER UPDATE OF text ON search_index BEGIN
  INSERT INTO search_index_fts(search_index_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO search_index_fts(rowid, text) VALUES (new.rowid, new.text);
END;

-- Backfill existing live searchable records so upgraded workspaces return complete results immediately.
INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'dashboard',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(dashboards.data) AS part
     WHERE part.type = 'text' AND part.value <> ''),
    ''
  ),
  NULL
FROM dashboards
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'widget',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(widgets.data) AS part
     WHERE part.type = 'text' AND part.value <> ''
       AND part.fullkey NOT GLOB '$.settings.character*'
       AND part.fullkey NOT GLOB '$.type*'
       AND part.fullkey NOT GLOB '$.dashboard*'
       AND part.fullkey NOT GLOB '$.height*'
       AND part.fullkey NOT GLOB '$.style*'
       AND part.fullkey NOT GLOB '$.icon*'
       AND part.fullkey NOT GLOB '$.colour*'),
    ''
  ),
  COALESCE(data ->> 'dashboard', 'home')
FROM widgets
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'theme',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(themes.data) AS part
     WHERE part.type = 'text' AND part.value <> ''),
    ''
  ),
  NULL
FROM themes
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'task',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(tasks.data) AS part
     WHERE part.type = 'text' AND part.value <> ''
       AND part.fullkey NOT GLOB '$.column*'
       AND part.fullkey NOT GLOB '$.category*'
       AND part.fullkey NOT GLOB '$.priority*'
       AND part.fullkey NOT GLOB '$.completed*'
       AND part.fullkey NOT GLOB '$.repeat*'),
    ''
  ),
  NULL
FROM tasks
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'habit',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(habits.data) AS part
     WHERE part.type = 'text' AND part.value <> ''
       AND part.fullkey NOT GLOB '$.colour*'
       AND part.fullkey NOT GLOB '$.every*'
       AND part.fullkey NOT GLOB '$.weekdays*'
       AND part.fullkey NOT GLOB '$.established*'
       AND part.fullkey NOT GLOB '$.followedFrom*'),
    ''
  ),
  NULL
FROM habits
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'tracked item',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(tracked_items.data) AS part
     WHERE part.type = 'text' AND part.value <> ''
       AND part.fullkey NOT GLOB '$.status*'
       AND part.fullkey NOT GLOB '$.doneAt*'
       AND part.fullkey NOT GLOB '$.url*'),
    ''
  ),
  NULL
FROM tracked_items
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'image',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(images.data) AS part
     WHERE part.type = 'text' AND part.value <> ''
       AND part.fullkey NOT GLOB '$.type*'),
    ''
  ),
  NULL
FROM images
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'note',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(notes.data) AS part
     WHERE part.type = 'text' AND part.value <> ''
       AND part.fullkey NOT GLOB '$.parent*'
       AND part.fullkey NOT GLOB '$.cover*'
       AND part.fullkey NOT GLOB '$.icon*'
       AND part.fullkey NOT GLOB '$.tags*'
       AND part.fullkey NOT GLOB '$.template*'),
    ''
  ),
  NULL
FROM notes
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'event',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(calendar_events.data) AS part
     WHERE part.type = 'text' AND part.value <> ''
       AND part.fullkey NOT GLOB '$.date*'
       AND part.fullkey NOT GLOB '$.endDate*'
       AND part.fullkey NOT GLOB '$.time*'
       AND part.fullkey NOT GLOB '$.endTime*'
       AND part.fullkey NOT GLOB '$.colour*'
       AND part.fullkey NOT GLOB '$.repeat*'
       AND part.fullkey NOT GLOB '$.skip*'),
    ''
  ),
  NULL
FROM calendar_events
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'calendar_feed',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(calendar_feeds.data) AS part
     WHERE part.type = 'text' AND part.value <> ''),
    ''
  ),
  NULL
FROM calendar_feeds
WHERE deleted_at IS NULL;

INSERT INTO search_index (record_type, record_id, updated_at, text, container_id)
SELECT
  'connection',
  id,
  updated_at,
  COALESCE(
    (SELECT group_concat(lower(part.value), char(10))
     FROM json_tree(live_sources.data) AS part
     WHERE part.type = 'text' AND part.value <> ''),
    ''
  ),
  NULL
FROM live_sources
WHERE deleted_at IS NULL;

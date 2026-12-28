-- Orders live notes for lists without reading every note, and finds archived notes directly.
CREATE INDEX notes_live_updated ON notes (updated_at DESC, seq DESC) WHERE deleted_at IS NULL;
CREATE INDEX notes_live_created ON notes (created_at DESC, seq DESC) WHERE deleted_at IS NULL;
CREATE INDEX notes_live_archived ON notes (data ->> 'archived', id) WHERE deleted_at IS NULL;

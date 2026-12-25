-- Folio SQLite Schema v1 (WAL + FTS5)
-- Single Source of Truth for EPUB books, sentence-level SourceBlocks, AI summaries,
-- card/free AI chat sessions, lightweight highlights, SiYuan bindings, and mobile sync.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS books (
  id                TEXT PRIMARY KEY,              -- Stable book key (preserves migrated Koodo key or UUID)
  file_hash         TEXT NOT NULL,                 -- Content hash (MD5/SHA256) matching summary & mobile sync
  title             TEXT NOT NULL,
  author            TEXT NOT NULL DEFAULT '',
  publisher         TEXT NOT NULL DEFAULT '',
  language          TEXT NOT NULL DEFAULT 'zh-CN',
  cover_path        TEXT,                          -- Relative path under app data covers/
  epub_path         TEXT NOT NULL,                 -- Relative path under app data books/
  source_format     TEXT NOT NULL DEFAULT 'epub',  -- 'epub' | 'markdown'
  group_name        TEXT NOT NULL DEFAULT '',      -- Optional 1-level user group (e.g., 精读 / 小说)
  completed         INTEGER NOT NULL DEFAULT 0,    -- 0 = active shelf, 1 = finished (shown in `done` group)
  last_view         TEXT NOT NULL DEFAULT 'auto' CHECK (last_view IN ('auto', 'summary', 'epub')),
  reading_progress  REAL NOT NULL DEFAULT 0.0,     -- 0.0 .. 1.0
  epub_cfi          TEXT,                          -- Last EPUB CFI location
  summary_anchor    TEXT,                          -- Last summary reading anchor JSON
  indexed_at        TEXT,
  figures_indexed_at TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  last_opened_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_books_hash ON books(file_hash);
CREATE INDEX IF NOT EXISTS idx_books_last_opened ON books(last_opened_at DESC);

CREATE TABLE IF NOT EXISTS chapters (
  id                TEXT NOT NULL,                 -- Logical chapter id (e.g., ch_0 / spine_0)
  book_id           TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  spine_index       INTEGER NOT NULL,
  spine_href        TEXT NOT NULL,
  title             TEXT NOT NULL,
  depth             INTEGER NOT NULL DEFAULT 0,
  from_toc          INTEGER NOT NULL DEFAULT 1,
  block_count       INTEGER NOT NULL DEFAULT 0,
  summarized_at     TEXT,                          -- Timestamp when chapter summary completed (including 0-card title chapters)
  PRIMARY KEY (book_id, id)
);

CREATE INDEX IF NOT EXISTS idx_chapters_order ON chapters(book_id, spine_index);

CREATE TABLE IF NOT EXISTS source_blocks (
  id                    TEXT NOT NULL,             -- Canonical sourceId (e.g., src_<hash8>_<ch>_<blk>_<sent>_<text10>)
  book_id               TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  book_hash             TEXT NOT NULL,
  chapter_id            TEXT NOT NULL,
  chapter_index         INTEGER NOT NULL,
  chapter_title         TEXT NOT NULL,
  logical_chapter_title TEXT NOT NULL DEFAULT '',
  spine_href            TEXT NOT NULL,
  block_index           INTEGER NOT NULL,
  sentence_index        INTEGER NOT NULL,
  occurrence            INTEGER NOT NULL DEFAULT 0,
  xpath                 TEXT NOT NULL,
  text_quote            TEXT NOT NULL,
  text_hash             TEXT NOT NULL,
  cfi_start             TEXT,
  cfi_end               TEXT,
  PRIMARY KEY (book_id, id)
);

CREATE INDEX IF NOT EXISTS idx_source_blocks_chapter ON source_blocks(book_id, chapter_id, block_index, sentence_index);

-- Parallel EPUB figure index (never alters SourceBlock.id / block_index stability)
CREATE TABLE IF NOT EXISTS book_figures (
  id                 TEXT NOT NULL,
  book_id            TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id         TEXT NOT NULL,
  spine_index        INTEGER NOT NULL,
  after_block_index  INTEGER NOT NULL,
  order_in_gap       INTEGER NOT NULL DEFAULT 0,
  zip_path           TEXT NOT NULL,
  mime_type          TEXT NOT NULL,
  width              INTEGER,
  height             INTEGER,
  alt                TEXT NOT NULL DEFAULT '',
  caption            TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (book_id, id)
);

CREATE INDEX IF NOT EXISTS idx_book_figures_book_chapter
  ON book_figures(book_id, chapter_id, spine_index, after_block_index, order_in_gap);

-- Full-text search index over all indexed EPUB sentences (trigram/unicode61 for CJK + Latin)
CREATE VIRTUAL TABLE IF NOT EXISTS source_blocks_fts USING fts5(
  book_id UNINDEXED,
  source_id UNINDEXED,
  chapter_id UNINDEXED,
  text_quote,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS summary_tasks (
  id                TEXT PRIMARY KEY,              -- task_<id>
  book_id           TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  book_hash         TEXT NOT NULL,
  channel           TEXT NOT NULL CHECK (channel IN ('antigravity', 'codex', 'gemini_web_zip')),
  model_id          TEXT NOT NULL DEFAULT '',
  reasoning_effort  TEXT NOT NULL DEFAULT '',
  prompt_hash       TEXT NOT NULL DEFAULT '',
  chapter_ids_json  TEXT NOT NULL,                 -- JSON string[]
  batches_json      TEXT NOT NULL,                 -- JSON SummaryBatch[]
  status            TEXT NOT NULL CHECK (status IN ('pending', 'running', 'ready', 'failed', 'interrupted', 'outdated')),
  error             TEXT,
  workspace_path    TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_summary_tasks_book ON summary_tasks(book_id, created_at DESC);

-- Committed summary cards per chapter (latest committed batch wins)
CREATE TABLE IF NOT EXISTS summary_items (
  book_id           TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id        TEXT NOT NULL,
  item_id           TEXT NOT NULL,
  task_id           TEXT NOT NULL,
  sort_order        INTEGER NOT NULL,
  level             INTEGER NOT NULL CHECK (level IN (5, 6)),
  topic_label       TEXT NOT NULL,
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  parent_item_id    TEXT,
  source_ids_json   TEXT NOT NULL,                 -- JSON string[]
  related_ids_json  TEXT NOT NULL DEFAULT '[]',    -- JSON string[]
  citations_json    TEXT NOT NULL,                 -- JSON SummaryCitation[]
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (book_id, chapter_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_summary_items_order ON summary_items(book_id, chapter_id, sort_order);

CREATE VIRTUAL TABLE IF NOT EXISTS summary_items_fts USING fts5(
  book_id UNINDEXED,
  chapter_id UNINDEXED,
  item_id UNINDEXED,
  title,
  body,
  topic_label,
  tokenize = 'trigram'
);

-- Unified AI chat sessions (both card-bound and free chapter/selection chats)
CREATE TABLE IF NOT EXISTS chat_sessions (
  id                  TEXT PRIMARY KEY,            -- chat_<uuid>
  book_id             TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  scope               TEXT NOT NULL CHECK (scope IN ('card', 'chapter', 'selection', 'book')),
  title               TEXT NOT NULL,
  chapter_id          TEXT,
  card_item_id        TEXT,
  selection_quote     TEXT,
  provider            TEXT NOT NULL CHECK (provider IN ('antigravity', 'codex')),
  model_id            TEXT NOT NULL DEFAULT '',
  reasoning_effort    TEXT NOT NULL DEFAULT '',
  external_session_id TEXT,                        -- agySessionId or codex threadId
  context_json        TEXT NOT NULL DEFAULT '{}',
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_book ON chat_sessions(book_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_card ON chat_sessions(book_id, card_item_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  id                    TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role                  TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content               TEXT NOT NULL,
  source_ids_json       TEXT NOT NULL DEFAULT '[]',
  external_sources_json TEXT NOT NULL DEFAULT '[]',
  attachments_json      TEXT NOT NULL DEFAULT '[]',
  created_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at ASC);

-- Lightweight EPUB highlights
CREATE TABLE IF NOT EXISTS highlights (
  id                TEXT PRIMARY KEY,
  book_id           TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id        TEXT NOT NULL,
  cfi_range         TEXT NOT NULL,
  source_id         TEXT,
  quote             TEXT NOT NULL,
  color             TEXT NOT NULL DEFAULT 'amber',
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_highlights_book ON highlights(book_id, created_at DESC);

-- Key-value app settings (theme, typography, AI prefs, watch folder, SiYuan config, mobile sync non-secret state)
-- Note: Sensitive passwords (e.g. Nutstore WebDAV app password) are stored encrypted via Windows DPAPI, never plaintext.
CREATE TABLE IF NOT EXISTS app_settings (
  key               TEXT PRIMARY KEY,
  value_json        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- Per-book SiYuan database bindings & topic doc memory
CREATE TABLE IF NOT EXISTS siyuan_bindings (
  book_id           TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  binding_json      TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- Migration ledger to guarantee idempotent, read-only incremental imports from Koodo AI Reader
CREATE TABLE IF NOT EXISTS migration_records (
  source_system     TEXT NOT NULL,                 -- 'koodo_ai_reader'
  source_book_key   TEXT NOT NULL,
  source_book_hash  TEXT NOT NULL,
  folio_book_id     TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  imported_at       TEXT NOT NULL,
  PRIMARY KEY (source_system, source_book_key)
);

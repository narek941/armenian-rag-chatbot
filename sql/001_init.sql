-- Knowledge base schema. {{EMBED_DIM}} is replaced by scripts/migrate.ts.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per Q&A item from the Google Sheet / CSV.
CREATE TABLE IF NOT EXISTS kb_entries (
  id           TEXT PRIMARY KEY,          -- stable id from the sheet, e.g. "hours"
  topic        TEXT NOT NULL,
  question     TEXT NOT NULL,             -- canonical question (Armenian)
  answer       TEXT NOT NULL,             -- the only text the bot may rely on
  source       TEXT NOT NULL,             -- where the fact comes from (page, doc, person)
  verified_at  DATE,                      -- when a human last checked it
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every phrasing (Armenian, Latin-script Armenian, Russian ...) gets its own vector.
CREATE TABLE IF NOT EXISTS kb_phrasings (
  id         BIGSERIAL PRIMARY KEY,
  entry_id   TEXT NOT NULL REFERENCES kb_entries(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  embedding  vector({{EMBED_DIM}}) NOT NULL
);
CREATE INDEX IF NOT EXISTS kb_phrasings_entry_idx ON kb_phrasings(entry_id);
CREATE INDEX IF NOT EXISTS kb_phrasings_hnsw ON kb_phrasings USING hnsw (embedding vector_cosine_ops);

-- Prices live in their own table. The bot quotes them verbatim, never computes or invents them.
CREATE TABLE IF NOT EXISTS prices (
  id           TEXT PRIMARY KEY,
  item         TEXT NOT NULL,             -- service name (Armenian)
  aliases      TEXT NOT NULL DEFAULT '',  -- other names, "|" separated
  price_amd    INTEGER,                   -- NULL = "price on consultation"
  price_note   TEXT NOT NULL DEFAULT '',  -- e.g. "from", "per tooth"
  source       TEXT NOT NULL,
  verified_at  DATE,
  embedding    vector({{EMBED_DIM}}) NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prices_hnsw ON prices USING hnsw (embedding vector_cosine_ops);

-- Log of every answer, to review mistakes and grow the eval set.
CREATE TABLE IF NOT EXISTS chat_log (
  id               BIGSERIAL PRIMARY KEY,
  channel          TEXT NOT NULL,          -- "web", "chatwoot", "cli", "eval"
  conversation_id  TEXT,
  question         TEXT NOT NULL,
  answer           TEXT NOT NULL,
  handed_off       BOOLEAN NOT NULL,
  top_score        REAL,
  sources          TEXT[] NOT NULL DEFAULT '{}',
  latency_ms       INTEGER,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

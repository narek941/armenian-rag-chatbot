-- Keyword side of the hybrid search (trigram word similarity).
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS kb_phrasings_trgm ON kb_phrasings USING gin (text gin_trgm_ops);

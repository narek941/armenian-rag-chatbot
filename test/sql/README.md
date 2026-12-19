# SQL checks

Scenario tests for database functions. They need a scratch Postgres 16 with pgvector and pg_trgm and a
tiny stand-in for Supabase's `auth` schema. Never run them against production.

```bash
createdb t
psql -d t -f test/sql/supabase-shim.sql
for f in supabase/migrations/*.sql; do psql -d t -v ON_ERROR_STOP=1 -q -f "$f"; done
psql -d t -v ON_ERROR_STOP=1 -q -f test/sql/billing-lifecycle.sql   # ends with "all checks passed"
```

Each test file runs in a transaction and rolls back.

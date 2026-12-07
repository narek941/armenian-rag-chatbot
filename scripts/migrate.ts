import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';

// --reset drops the knowledge-base tables (needed after changing EMBED_DIM). chat_log is kept.
if (process.argv.includes('--reset')) {
  await pool.query('DROP TABLE IF EXISTS kb_phrasings, kb_entries, prices');
  console.log('dropped kb_phrasings, kb_entries, prices');
}

const dir = join(import.meta.dirname, '..', 'sql');
for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  const sql = readFileSync(join(dir, f), 'utf8').replaceAll('{{EMBED_DIM}}', String(config.EMBED_DIM));
  await pool.query(sql);
  console.log(`applied ${f}`);
}
await pool.end();

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';

const dir = join(import.meta.dirname, '..', 'sql');
for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  const sql = readFileSync(join(dir, f), 'utf8').replaceAll('{{EMBED_DIM}}', String(config.EMBED_DIM));
  await pool.query(sql);
  console.log(`applied ${f}`);
}
await pool.end();

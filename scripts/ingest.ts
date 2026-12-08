/**
 * Loads the knowledge base into Postgres. The sheet is the source of truth:
 * rows removed from the sheet are removed from the database.
 *
 *   npm run ingest                                   # data/kb.csv + data/prices.csv
 *   npm run ingest -- --kb <csv|url> --prices <csv|url>
 */
import { parseArgs } from 'node:util';
import { config } from '../src/config.js';
import { pool, toVector } from '../src/db.js';
import { KbRow, PriceRow, readCsv, splitPhrasings, validateRows } from '../src/kb/load.js';
import { createEmbedder } from '../src/llm/index.js';

const { values } = parseArgs({
  options: {
    kb: { type: 'string', default: process.env.KB_CSV ?? 'data/kb.csv' },
    prices: { type: 'string', default: process.env.PRICES_CSV ?? 'data/prices.csv' },
  },
});

const embedder = createEmbedder();
const kb = validateRows(KbRow, await readCsv(values.kb!), values.kb!);
const prices = validateRows(PriceRow, await readCsv(values.prices!), values.prices!);

// Each entry: canonical question + all phrasings get their own vector.
// The answer is indexed too, so a question can match words that only appear in the answer.
const phrasings = kb.flatMap((r) => [r.question, ...splitPhrasings(r.phrasings), r.answer].map((text) => ({ id: r.id, text })));
// Price words in all three scripts help "how much is X" questions land on the price row.
const priceTexts = prices.map((p) => [p.item, ...splitPhrasings(p.aliases), 'գին', 'gin', 'цена'].join(' | '));

console.log(`embedding ${phrasings.length} phrasings + ${prices.length} prices with ${embedder.name} ...`);
const pv = await embedder.embed(phrasings.map((p) => p.text));
const prv = await embedder.embed(priceTexts);
if (pv[0] && pv[0].length !== config.EMBED_DIM) {
  throw new Error(`Embedding has ${pv[0].length} dims but EMBED_DIM=${config.EMBED_DIM}. Fix .env and re-run migrate.`);
}

const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query('DELETE FROM kb_entries WHERE NOT (id = ANY($1))', [kb.map((r) => r.id)]);
  await client.query('DELETE FROM prices WHERE NOT (id = ANY($1))', [prices.map((r) => r.id)]);
  for (const r of kb) {
    await client.query(
      `INSERT INTO kb_entries (id, topic, question, answer, source, verified_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (id) DO UPDATE SET topic=$2, question=$3, answer=$4, source=$5, verified_at=$6, updated_at=now()`,
      [r.id, r.topic, r.question, r.answer, r.source, r.verified_at],
    );
    await client.query('DELETE FROM kb_phrasings WHERE entry_id = $1', [r.id]);
  }
  for (let i = 0; i < phrasings.length; i++) {
    await client.query('INSERT INTO kb_phrasings (entry_id, text, embedding) VALUES ($1,$2,$3)', [
      phrasings[i].id,
      phrasings[i].text,
      toVector(pv[i]),
    ]);
  }
  for (let i = 0; i < prices.length; i++) {
    const p = prices[i];
    await client.query(
      `INSERT INTO prices (id, item, aliases, price_amd, price_note, source, verified_at, embedding, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
       ON CONFLICT (id) DO UPDATE SET item=$2, aliases=$3, price_amd=$4, price_note=$5, source=$6, verified_at=$7, embedding=$8, updated_at=now()`,
      [p.id, p.item, p.aliases, p.price_amd, p.price_note, p.source, p.verified_at, toVector(prv[i])],
    );
  }
  await client.query('COMMIT');
  console.log(`loaded ${kb.length} Q&A entries (${phrasings.length} phrasings) and ${prices.length} prices`);
} catch (e) {
  await client.query('ROLLBACK');
  throw e;
} finally {
  client.release();
  await pool.end();
}

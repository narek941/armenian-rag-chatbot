/** Retrieval check without the LLM answer step: is the expected entry among the contexts the model would see? */
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { readCsv } from '../src/kb/load.js';
import { createEmbedder, createLlm } from '../src/llm/index.js';
import { findContexts } from '../src/rag/answer.js';
import { PgRetriever } from '../src/rag/retrieve.js';

const rows = (await readCsv(process.argv[2] ?? 'data/eval.csv')) as { question: string; expected: string }[];
const deps = { retriever: new PgRetriever(pool), llm: createLlm(), embedder: createEmbedder() };
let hit = 0, n = 0, emptyOnHandoff = 0, handoffs = 0;
for (const r of rows) {
  if (r.expected === 'BOT') continue;
  const { contexts } = await findContexts(deps, r.question);
  const ids = contexts.map((c) => c.id);
  if (r.expected === 'HANDOFF') {
    handoffs++;
    if (ids.length === 0) emptyOnHandoff++;
    continue;
  }
  n++;
  if (ids.includes(r.expected)) hit++;
  else console.log(`miss ${r.expected.padEnd(20)} ${r.question}  -> ${ids.join(', ') || '-'}`);
}
console.log(`recall@${config.TOP_K}${config.RERANK ? ' (rerank)' : ''}: ${hit}/${n} · no context on HANDOFF questions: ${emptyOnHandoff}/${handoffs}`);
await pool.end();

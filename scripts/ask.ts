/** Ask one question from the terminal:  npm run ask -- "Քանի՞սն է բացվում կլինիկան" */
import { pool } from '../src/db.js';
import { createEmbedder, createLlm } from '../src/llm/index.js';
import { answerQuestion, logAnswer } from '../src/rag/answer.js';
import { PgRetriever } from '../src/rag/retrieve.js';

const q = process.argv.slice(2).join(' ').trim();
if (!q) {
  console.error('usage: npm run ask -- "<question>"');
  process.exit(1);
}
const r = await answerQuestion({ db: pool, retriever: new PgRetriever(pool), llm: createLlm(), embedder: createEmbedder() }, q);
await logAnswer(pool, 'cli', null, q, r);
console.log(`\n${r.answer}\n`);
console.log(`handoff=${r.handoff} reason=${r.reason} lang=${r.lang} top=${r.topScore?.toFixed(3)} ${r.latencyMs}ms`);
console.log('retrieved:', r.contexts.map((c) => `${c.id}(${c.score.toFixed(2)})`).join(', ') || '-');
await pool.end();

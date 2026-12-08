/**
 * Runs the eval set and prints an accuracy report.
 *
 *   npm run eval                       # full pipeline (needs Ollama)
 *   npm run eval -- --retrieval-only   # only checks search, no LLM; fast for tuning MIN_SCORE
 *   npm run eval -- --file data/eval.csv
 *
 * eval.csv columns:
 *   question     - what the customer writes
 *   expected     - KB entry id, "price:<id>", HANDOFF when the bot must pass to a human,
 *                  or BOT when the bot must reply itself without facts (greeting, thanks, clarifying question)
 *   must_contain - optional; the answer must contain one of these "|"-separated strings
 *   lang         - informative: hy / hy-latn / ru
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { readCsv } from '../src/kb/load.js';
import { createEmbedder, createLlm } from '../src/llm/index.js';
import { answerQuestion, findContexts, logAnswer } from '../src/rag/answer.js';
import { PgRetriever } from '../src/rag/retrieve.js';

const { values } = parseArgs({
  options: {
    file: { type: 'string', default: 'data/eval.csv' },
    'retrieval-only': { type: 'boolean', default: false },
  },
});
const retrievalOnly = values['retrieval-only']!;

type Row = { question: string; expected: string; must_contain?: string; lang?: string };
const rows = (await readCsv(values.file!)) as Row[];
const llm = createLlm();
const topics = (await pool.query('SELECT DISTINCT topic FROM kb_entries')).rows.map((r) => r.topic as string);
const embedder = createEmbedder();

type Verdict = 'correct' | 'wrong' | 'missed_handoff' | 'unneeded_handoff' | 'correct_handoff';
const results: { row: Row; verdict: Verdict; top: string; score: number | null; answer: string; ms: number }[] = [];

for (const row of rows) {
  const mustHandoff = row.expected.toUpperCase() === 'HANDOFF';
  const botOnly = row.expected.toUpperCase() === 'BOT';
  if (retrievalOnly && botOnly) continue; // small talk is not a retrieval question
  if (retrievalOnly) {
    const t0 = Date.now();
    const { contexts: ctx } = await findContexts({ retriever: new PgRetriever(pool), llm, embedder }, row.question);
    const top = ctx[0]?.id ?? '-';
    const verdict: Verdict = mustHandoff
      ? ctx.length === 0 ? 'correct_handoff' : 'missed_handoff'
      : ctx.length === 0 ? 'unneeded_handoff' : top === row.expected ? 'correct' : 'wrong';
    results.push({ row, verdict, top, score: ctx[0]?.score ?? null, answer: ctx.map((c) => c.id).join(', '), ms: Date.now() - t0 });
  } else {
    const r = await answerQuestion({ db: pool, retriever: new PgRetriever(pool), llm, embedder, topics }, row.question);
    await logAnswer(pool, 'eval', null, row.question, r);
    const alts = (row.must_contain ?? '').split('|').map((s) => s.trim()).filter(Boolean);
    const norm = (s: string) => s.toLowerCase().replace(/(?<=\d)[\s,. ](?=\d{3}\b)/g, '');
    const containsOk = alts.length === 0 || alts.some((a) => norm(r.answer).includes(norm(a)));
    const usedExpected = r.sources.some((s) => s.id === row.expected) || r.contexts[0]?.id === row.expected;
    const verdict: Verdict = mustHandoff
      ? r.handoff ? 'correct_handoff' : 'missed_handoff'
      : r.handoff ? 'unneeded_handoff'
      : botOnly ? (r.reason === 'smalltalk' || r.reason === 'clarify') && containsOk ? 'correct' : 'wrong'
      : containsOk && usedExpected ? 'correct' : 'wrong';
    results.push({ row, verdict, top: r.contexts[0]?.id ?? '-', score: r.topScore, answer: r.answer, ms: r.latencyMs });
  }
  const last = results.at(-1)!;
  console.log(`${last.verdict.padEnd(17)} ${last.top.padEnd(20)} ${last.score?.toFixed(2) ?? ' -  '}  ${row.question}`);
}

const count = (v: Verdict) => results.filter((r) => r.verdict === v).length;
const answerable = results.filter((r) => r.row.expected.toUpperCase() !== 'HANDOFF').length;
const handoffRows = results.length - answerable;
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
const avgMs = Math.round(results.reduce((s, r) => s + r.ms, 0) / (results.length || 1));

const summary = [
  `# Eval report — ${new Date().toISOString().slice(0, 16)}`,
  '',
  `Mode: ${retrievalOnly ? 'retrieval only' : 'full pipeline'} · LLM: ${retrievalOnly && !config.RERANK ? '-' : llm.name} · rerank: ${config.RERANK} · embeddings: ${embedder.name} · MIN_SCORE=${config.MIN_SCORE} · TOP_K=${config.TOP_K}`,
  '',
  `| Metric | Value |`,
  `|---|---|`,
  `| Correct answers (of answerable) | ${count('correct')}/${answerable} = **${pct(count('correct'), answerable)}** |`,
  `| Wrong answers (dangerous) | **${count('wrong')}** |`,
  `| Answered when it had to hand off (dangerous) | **${count('missed_handoff')}** |`,
  `| Correct hand-offs | ${count('correct_handoff')}/${handoffRows} |`,
  `| Unneeded hand-offs (safe, but costs a human) | ${count('unneeded_handoff')} |`,
  `| Avg latency | ${avgMs} ms |`,
  '',
  `Launch gate from the plan: ≥85% correct and 0 dangerous answers.`,
  '',
  `| Verdict | Expected | Top hit | Score | Question | Answer |`,
  `|---|---|---|---|---|---|`,
  ...results.map(
    (r) =>
      `| ${r.verdict} | ${r.row.expected} | ${r.top} | ${r.score?.toFixed(2) ?? '-'} | ${r.row.question} | ${r.answer.replace(/\n+/g, ' ').replaceAll('|', '/')} |`,
  ),
].join('\n');

mkdirSync('reports', { recursive: true });
const file = `reports/eval-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.md`;
writeFileSync(file, summary);
console.log(`\n${summary.split('\n').slice(0, 13).join('\n')}\n\nFull report: ${file}`);
await pool.end();

/**
 * The demo company with a LOCAL model, no database and no cloud: everything runs on this computer.
 *
 *   npm run demo:local -- bible [--out data/demo-zhpit/bible.md]
 *       the teacher reads data/demo-zhpit (knowledge base, prices, WhatsApp history) and writes the guide
 *   npm run demo:local -- eval [--bible data/demo-zhpit/bible.md] [--out data/demo-zhpit/eval-local.md] [--no-bible]
 *       the bot answers every question of data/demo-zhpit/eval.csv from the knowledge base + guide
 *
 * Model settings come from .env / the environment, e.g. for Ollama on a Mac with 16 GB:
 *   LLM_PROVIDER=ollama LLM_MODEL=gemma4:12b TEACHER_PROVIDER=ollama TEACHER_MODEL=gemma4:12b \
 *   EMBED_PROVIDER=ollama EMBED_MODEL=embeddinggemma EMBED_DIM=768 TEACHER_TIMEOUT_MS=900000 LLM_TIMEOUT_MS=300000
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parse } from 'csv-parse/sync';
import { config } from '../src/config.js';
import { createEmbedder, createLlm, createTeacher } from '../src/llm/index.js';
import { botView, compileBible, type BibleSources } from '../src/bible/compile.js';
import { answerQuestion } from '../src/rag/answer.js';
import { MemoryRetriever } from '../src/rag/memory.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string', default: 'data/demo-zhpit' },
    out: { type: 'string', default: '' },
    bible: { type: 'string', default: '' },
    'no-bible': { type: 'boolean', default: false },
    only: { type: 'string', default: '' }, // eval: only rows whose source is one of these (comma-separated)
  },
});
const dir = values.dir!;
const cmd = positionals[0];
const csv = (f: string) => parse(readFileSync(`${dir}/${f}`, 'utf8'), { columns: true, skip_empty_lines: true, trim: true, bom: true }) as Record<string, string>[];
const co = JSON.parse(readFileSync(`${dir}/company.json`, 'utf8'));

/** The same shape as the database function bible_sources(), built from the demo files. */
export function demoSources(): BibleSources {
  const wa = JSON.parse(readFileSync(`${dir}/whatsapp.json`, 'utf8')) as { conversations: { turns: ({ c: string } | { o: string })[] }[] };
  return {
    company: { name: co.name, about: co.about, greeting: co.greeting, handoffText: co.handoff_text, phone: co.contact_phone, email: co.contact_email },
    kb: csv('kb.csv').map((r) => ({ topic: r.topic, question: r.question, answer: r.answer, source: r.source })),
    prices: csv('prices.csv').map((r) => ({ item: r.item, priceAmd: /^\d+$/.test(r.price_amd) ? Number(r.price_amd) : null, note: r.price_note })),
    documents: [],
    dialogs: wa.conversations.map((c) => c.turns.map((t) => ('c' in t ? { role: 'customer', text: t.c } : { role: 'operator', text: t.o }))),
    unanswered: [],
  };
}

if (cmd === 'bible') {
  const teacher = createTeacher();
  console.error(`teacher ${teacher.name}, timeout ${config.TEACHER_TIMEOUT_MS / 1000} s …`);
  const b = await compileBible(teacher, demoSources(), 'hy');
  const out = values.out || `${dir}/bible.md`;
  writeFileSync(out, b.content + '\n');
  console.error(`wrote ${out}: ${b.content.length} chars in ${Math.round(b.ms / 1000)} s, sources ${JSON.stringify(b.sources)}`);
  if (b.notes) console.error(`⚠ ${b.notes}`);
} else if (cmd === 'eval') {
  const embedder = createEmbedder();
  const llm = createLlm();
  const retriever = await MemoryRetriever.fromCsv(readFileSync(`${dir}/kb.csv`, 'utf8'), readFileSync(`${dir}/prices.csv`, 'utf8'), embedder);
  const bibleFile = values.bible || `${dir}/bible.md`;
  const bible = values['no-bible'] ? null : { version: 1, text: botView(readFileSync(bibleFile, 'utf8')) };
  const topics = [...new Set(csv('kb.csv').map((r) => r.topic))];
  const only = values.only ? values.only.split(',') : null;
  const rows = csv('eval.csv').filter((r) => !only || only.includes(r.source));
  const norm = (s: string) => s.toLowerCase().replace(/[\s  ]+/g, ' ');
  type Res = { row: Record<string, string>; ok: boolean; why: string; answer: string; ms: number };
  const res: Res[] = [];
  console.error(`model ${llm.name}, embeddings ${embedder.name}, guide ${bible ? bibleFile : 'none'}, ${rows.length} questions`);
  for (const r of rows) {
    const a = await answerQuestion({ retriever, llm, fastLlm: null, embedder, topics, business: co.name, bible }, r.question, []).catch((e) => ({
      answer: String(e), handoff: false, reason: 'error', latencyMs: 0,
    }));
    let ok: boolean, why = '';
    if (r.expect === 'HANDOFF') { ok = a.handoff; if (!ok) why = 'должен был передать человеку'; }
    else if (r.expect === 'BOT') { ok = !a.handoff && a.reason !== 'error'; if (!ok) why = 'должен был ответить сам'; }
    else {
      const want = r.must_contain.split('|').map((x) => x.trim()).filter(Boolean);
      const has = !want.length || want.some((w) => norm(a.answer).includes(norm(w)));
      ok = !a.handoff && has && a.reason !== 'error';
      if (!ok) why = a.handoff ? 'передал человеку' : !has ? `нет «${want.join(' / ')}»` : a.reason;
    }
    res.push({ row: r, ok, why, answer: a.answer, ms: a.latencyMs });
    process.stderr.write(ok ? '✓' : '✗');
  }
  process.stderr.write('\n');
  const group = (k: string) =>
    [...new Set(res.map((r) => r.row[k]))].map((g) => { const rs = res.filter((r) => r.row[k] === g); return `| ${g} | ${rs.filter((r) => r.ok).length}/${rs.length} |`; }).join('\n');
  const okN = res.filter((r) => r.ok).length;
  const ms = res.map((r) => r.ms).sort((a, b) => a - b);
  const report = `# Local eval: ${co.name} — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}

Model **${llm.name}**, embeddings **${embedder.name}**, guide: ${bible ? bibleFile : 'none'}

**${okN}/${res.length} (${Math.round((100 * okN) / res.length)}%)**, median answer ${((ms[Math.floor(ms.length / 2)] ?? 0) / 1000).toFixed(1)} s

| expect | ok |
|---|---|
${group('expect')}

| source of the fact | ok |
|---|---|
${group('source')}

| lang | ok |
|---|---|
${group('lang')}

## Failures

${res.filter((r) => !r.ok).map((r) => `- **${r.row.question}** (${r.row.expect}, ${r.row.source}): ${r.why}\n  > ${r.answer.replace(/\n+/g, ' ').slice(0, 300)}`).join('\n') || 'none'}
`;
  if (values.out) writeFileSync(values.out, report);
  console.log(report);
} else {
  console.error('usage: npm run demo:local -- bible | eval [--no-bible] [--out file]');
  process.exit(1);
}

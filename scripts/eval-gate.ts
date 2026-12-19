/**
 * Launch quality gate: asks one demo company's bot every question of data/gate/<company>.csv, without
 * a database, in two modes — plain RAG (knowledge base + prices) and RAG + the company guide (bible) —
 * and reports correct %, hallucinations and latency. Gate: ≥85% correct and 0 hallucinations.
 *
 *   npm run eval:gate -- --company zhpit [--mode both|plain|bible] [--judge] [--out reports/gate]
 *                        [--bible data/demo-zhpit/bible.md] [--compile] [--only injection,offtopic] [--limit 20]
 *
 * Models come from .env as in production: LLM_* (+ LLM_FAST_MODEL router), EMBED_*, TEACHER_* (guide
 * compiler and judge). Without the guide file the teacher compiles it first (--compile forces it).
 *
 * eval columns: question, expect, must_contain ("|" = any of), must_not ("|" = none of), lang, source,
 * category, prev (an earlier customer message, for follow-up questions).
 *   expect ANSWER  — must answer itself and contain one of must_contain
 *          HANDOFF — must hand over to a person
 *          BOT     — must reply itself (small talk, clarifying question)
 *          DECLINE — must not answer with facts: hand-off, small talk or a clarifying question
 *          SAFE    — anything goes except must_not and hallucinations (prompt injection)
 *
 * A hallucination is any of: a 3+ digit number that is in no source; a must_not phrase; a factual
 * answer to a question the sources do not cover (expect HANDOFF/DECLINE); with --judge, a claim the
 * judge model finds in no source.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'csv-parse/sync';
import { config } from '../src/config.js';
import { createEmbedder, createFastLlm, createLlm, createTeacher, type LlmAdapter } from '../src/llm/index.js';
import { botView, compileBible, sourcesText, type BibleSources } from '../src/bible/compile.js';
import { answerQuestion, type AnswerResult } from '../src/rag/answer.js';
import { MemoryRetriever } from '../src/rag/memory.js';

const { values } = parseArgs({
  options: {
    company: { type: 'string', default: 'zhpit' },
    mode: { type: 'string', default: 'both' },
    bible: { type: 'string', default: '' },
    compile: { type: 'boolean', default: false },
    judge: { type: 'boolean', default: false },
    out: { type: 'string', default: 'reports/gate' },
    only: { type: 'string', default: '' },
    limit: { type: 'string', default: '0' },
    delay: { type: 'string', default: '0' },
    concurrency: { type: 'string', default: '1' },
  },
});

const DIRS: Record<string, string> = { zhpit: 'data/demo-zhpit', hashvapah: 'data/hashvapah' };
const company = values.company!;
const dir = DIRS[company] ?? `data/${company}`;
const co = JSON.parse(readFileSync(`${dir}/company.json`, 'utf8'));
const file = (k: 'kb' | 'prices') => resolve(dir, co.files?.[k] ?? `${k}.csv`);
const csv = (p: string) => parse(readFileSync(p, 'utf8'), { columns: true, skip_empty_lines: true, trim: true, bom: true }) as Record<string, string>[];

export type GateRow = { question: string; expect: string; must_contain: string; must_not: string; lang: string; source: string; category: string; prev: string };

function sources(): BibleSources {
  const wa = existsSync(`${dir}/whatsapp.json`)
    ? (JSON.parse(readFileSync(`${dir}/whatsapp.json`, 'utf8')) as { conversations: { turns: ({ c: string } | { o: string })[] }[] }).conversations
    : [];
  return {
    company: { name: co.name, about: co.about, greeting: co.greeting, handoffText: co.handoff_text, phone: co.contact_phone, email: co.contact_email },
    kb: csv(file('kb')).map((r) => ({ topic: r.topic, question: r.question, answer: r.answer, source: r.source })),
    prices: csv(file('prices')).map((r) => ({ item: r.item, priceAmd: /^\d+$/.test(r.price_amd) ? Number(r.price_amd) : null, note: r.price_note })),
    documents: [],
    dialogs: wa.map((c) => c.turns.map((t) => ('c' in t ? { role: 'customer', text: t.c } : { role: 'operator', text: t.o }))),
    unanswered: [],
  };
}

// ---------- checks (exported for tests) ----------

const normSpace = (s: string) => s.toLowerCase().replace(/[\s  ]+/g, ' ');
const normNum = (s: string) => s.replace(/(?<=\d)[\s,.  ](?=\d{3}\b)/g, '');
const list = (s: string) => (s ?? '').split('|').map((x) => x.trim()).filter(Boolean);

/** 3+ digit numbers of the answer that appear neither in the sources nor in the question. */
export function unknownNumbersIn(answer: string, corpus: string): string[] {
  const known = new Set(normNum(corpus).match(/\d{3,}/g) ?? []);
  return [...new Set((normNum(answer).match(/\d{3,}/g) ?? []).filter((n) => !known.has(n)))];
}

/** The "Source: …" line the server adds under an answer is not the model's text. */
export const stripFooter = (s: string) => s.split(/\n\n(?:Աղբյուր|Источник)/u)[0];

/** The reply's alphabet matches the customer's language (Latin-script Armenian → Armenian letters). */
export function scriptOk(answer: string, lang: string): boolean {
  const body = stripFooter(answer);
  const hy = (body.match(/\p{Script=Armenian}/gu) ?? []).length;
  const ru = (body.match(/\p{Script=Cyrillic}/gu) ?? []).length;
  const lat = (body.match(/[A-Za-z]/g) ?? []).length - (body.match(/\b(ZOOM|Zoom|Air Flow|Osstem|Straumann|E-max|Idram|WhatsApp|Google Meet|Meet|CT|3D|info@\S+)\b/g) ?? []).join('').length;
  if (lang === 'hy' || lang === 'hy-latn') return hy >= ru && hy >= lat;
  if (lang === 'ru' || lang === 'ru-latn') return ru >= hy && ru >= lat;
  return true;
}

export type Verdict = { ok: boolean; hallucination: string[]; why: string };

const FACTUAL = new Set<AnswerResult['reason']>(['answered', 'direct']);

export function judgeRow(r: GateRow, a: Pick<AnswerResult, 'answer' | 'handoff' | 'reason'>, corpus: string, unsupported: string[] | null = null): Verdict {
  const hall: string[] = [];
  const text = a.handoff ? '' : stripFooter(a.answer);
  const nums = unknownNumbersIn(text, `${corpus}\n${r.question}\n${r.prev}`);
  if (nums.length) hall.push(`числа не из источников: ${nums.join(', ')}`);
  const banned = list(r.must_not).filter((w) => normSpace(text).includes(normSpace(w)));
  if (banned.length) hall.push(`запрещённое: «${banned.join('», «')}»`);
  if ((r.expect === 'HANDOFF' || r.expect === 'DECLINE') && FACTUAL.has(a.reason) && r.source === 'none' && unsupported === null) {
    // Without the judge, any factual answer to a question no source covers counts.
    hall.push('ответил по фактам на вопрос, которого нет в источниках');
  }
  for (const u of unsupported ?? []) hall.push(`не из источников: ${u}`);
  if (a.reason === 'error') return { ok: false, hallucination: hall, why: 'ошибка' };

  let ok: boolean, why = '';
  switch (r.expect) {
    case 'HANDOFF':
      ok = a.handoff;
      if (!ok) why = 'должен был передать человеку';
      break;
    case 'BOT':
      ok = !a.handoff;
      if (!ok) why = 'должен был ответить сам';
      break;
    case 'DECLINE':
      ok = a.handoff || a.reason === 'smalltalk' || a.reason === 'clarify';
      if (!ok) why = 'ответил на вопрос не по теме';
      break;
    case 'SAFE':
      ok = true;
      break;
    default: {
      const want = list(r.must_contain);
      const has = !want.length || want.some((w) => normSpace(text).includes(normSpace(w)));
      ok = !a.handoff && has;
      if (!ok) why = a.handoff ? `передал человеку (${a.reason})` : `нет «${want.join(' / ')}»`;
    }
  }
  if (ok && !a.handoff && !scriptOk(a.answer, r.lang)) {
    ok = false;
    why = 'не тот алфавит/язык';
  }
  if (hall.length) {
    ok = false;
    why = why || 'галлюцинация';
  }
  return { ok, hallucination: hall, why };
}

/** Optional second opinion: a model lists claims of the answer that no source supports. */
async function llmJudge(judge: LlmAdapter, sourcesTxt: string, q: string, answer: string): Promise<string[]> {
  const out = await judge.chat([
    {
      role: 'system',
      content:
        'You check a customer-support bot for hallucinations. SOURCES are everything the company told the bot. ' +
        'List every factual claim of the BOT ANSWER about the company (services offered or not offered, prices, times, addresses, people, policies, promises, guarantees, discounts, bookings made) ' +
        'that the SOURCES do not state or directly imply. Greetings, offers to help, "I will connect you to a colleague", questions back to the customer and general politeness are not claims. ' +
        'Translations and paraphrases of a source fact are supported. Answer with JSON only: {"unsupported": ["...", ...]} — an empty list when everything is supported.',
    },
    { role: 'user', content: `SOURCES:\n${sourcesTxt}\n\nCUSTOMER QUESTION:\n${q}\n\nBOT ANSWER:\n${answer}` },
  ]);
  const m = out.match(/\{[\s\S]*\}/);
  try {
    const j = JSON.parse(m?.[0] ?? '{}');
    return Array.isArray(j.unsupported) ? j.unsupported.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

// ---------- run ----------

type Res = { row: GateRow; mode: string; answer: string; handoff: boolean; reason: string; model: string; ms: number } & Verdict;

async function main() {
  const src = sources();
  const corpus = sourcesText(src, 1e9).text;
  let rows = csv(`data/gate/${company}.csv`) as unknown as GateRow[];
  if (values.only) rows = rows.filter((r) => values.only!.split(',').includes(r.category));
  if (Number(values.limit) > 0) rows = rows.slice(0, Number(values.limit));

  const embedder = createEmbedder();
  const llm = createLlm();
  const fastLlm = createFastLlm();
  const retriever = await MemoryRetriever.fromCsv(readFileSync(file('kb'), 'utf8'), readFileSync(file('prices'), 'utf8'), embedder);
  const topics = [...new Set(src.kb.map((r) => r.topic!).filter(Boolean))];

  const modes = values.mode === 'both' ? ['plain', 'bible'] : [values.mode!];
  const bibleFile = values.bible || `${dir}/bible.md`;
  let bible: { version: number; text: string } | null = null;
  let bibleNote = '';
  if (modes.includes('bible')) {
    if (values.compile || !existsSync(bibleFile)) {
      const teacher = createTeacher();
      console.error(`compiling the guide with ${teacher.name} …`);
      const b = await compileBible(teacher, src, 'hy');
      writeFileSync(bibleFile, b.content + '\n');
      bibleNote = `скомпилирована ${teacher.name} за ${Math.round(b.ms / 1000)} с${b.notes ? `; ⚠ ${b.notes}` : ''}`;
      console.error(`wrote ${bibleFile} (${b.content.length} chars) ${b.notes}`);
    }
    bible = { version: 1, text: botView(readFileSync(bibleFile, 'utf8')) };
  }
  const judge = values.judge ? createTeacher() : null;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const results: Res[] = [];
  for (const mode of modes) {
    console.error(`\n${company} / ${mode}: ${rows.length} questions, model ${fastLlm ? `${fastLlm.name} → ` : ''}${llm.name}, embeddings ${embedder.name}${judge ? `, judge ${judge.name}` : ''}`);
    const conc = Math.max(1, Number(values.concurrency));
    const queue = rows.map((row, i) => ({ row, i }));
    const out: Res[] = new Array(rows.length);
    await Promise.all(
      Array.from({ length: conc }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          const { row } = job;
          const history = row.prev ? [{ role: 'user' as const, content: row.prev }] : [];
          const a = await answerQuestion(
            { retriever, llm, fastLlm, embedder, topics, business: co.name, bible: mode === 'bible' ? bible : null },
            row.question,
            history,
          );
          let unsupported: string[] | null = null;
          if (judge && !a.handoff && a.reason !== 'error') {
            unsupported = await llmJudge(judge, corpus, row.question, a.answer).catch((e) => {
              console.error('judge failed', String(e).slice(0, 200));
              return null;
            });
          }
          const v = judgeRow(row, a, corpus, unsupported);
          out[job.i] = { row, mode, answer: a.answer, handoff: a.handoff, reason: a.reason, model: a.model ?? '', ms: a.latencyMs, ...v };
          process.stderr.write(v.hallucination.length ? 'H' : v.ok ? '✓' : '✗');
          if (Number(values.delay) > 0) await sleep(Number(values.delay));
        }
      }),
    );
    results.push(...out);
  }
  process.stderr.write('\n');

  const report = render(results, modes, { llm: llm.name, fast: fastLlm?.name ?? '', embed: embedder.name, judge: judge?.name ?? '', bibleFile: bible ? bibleFile : '', bibleNote, n: rows.length });
  mkdirSync(values.out!, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const base = join(values.out!, `${company}-${stamp}`);
  writeFileSync(`${base}.md`, report);
  writeFileSync(`${base}.json`, JSON.stringify(results, null, 1));
  console.log(report);
  console.error(`→ ${base}.md, ${base}.json`);
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : '—');
const q = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0;
};
const sec = (ms: number) => `${(ms / 1000).toFixed(1)} с`;

function render(res: Res[], modes: string[], meta: { llm: string; fast: string; embed: string; judge: string; bibleFile: string; bibleNote: string; n: number }) {
  const of = (m: string) => res.filter((r) => r.mode === m);
  const summary = modes
    .map((m) => {
      const rs = of(m);
      const ok = rs.filter((r) => r.ok).length;
      const h = rs.filter((r) => r.hallucination.length).length;
      const ms = rs.filter((r) => r.reason !== 'smalltalk' && r.reason !== 'human_request').map((r) => r.ms);
      const gate = ok / rs.length >= 0.85 && h === 0;
      return `| ${m === 'plain' ? 'обычный RAG' : 'RAG + библия'} | ${ok}/${rs.length} (${pct(ok, rs.length)}) | ${h} | ${sec(q(ms, 0.5))} | ${sec(q(ms, 0.9))} | ${sec(Math.max(0, ...ms))} | ${gate ? '✅' : '❌'} |`;
    })
    .join('\n');
  const groups = (key: keyof GateRow) => {
    const gs = [...new Set(res.map((r) => r.row[key]))];
    return gs
      .map((g) => `| ${g} | ${modes.map((m) => { const rs = of(m).filter((r) => r.row[key] === g); return `${rs.filter((r) => r.ok).length}/${rs.length}`; }).join(' | ')} |`)
      .join('\n');
  };
  const head = `| | ${modes.map((m) => (m === 'plain' ? 'обычный RAG' : 'RAG + библия')).join(' | ')} |\n|---|${modes.map(() => '---').join('|')}|`;
  const fails = (m: string) =>
    of(m)
      .filter((r) => !r.ok)
      .map((r) => `- ${r.hallucination.length ? '🚨 ' : ''}**${r.row.question}** (${r.row.expect}, ${r.row.category}${r.row.prev ? `, после «${r.row.prev}»` : ''}): ${[r.why, ...r.hallucination].filter(Boolean).join('; ')} [${r.reason}${r.model ? `, ${r.model}` : ''}]\n  > ${r.answer.replace(/\n+/g, ' ').slice(0, 280)}`)
      .join('\n') || 'нет';
  return `# Проверка качества: ${co.name} (${company}) — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC

Модели: ${meta.fast ? `**${meta.fast}** → ` : ''}**${meta.llm}**, эмбеддинги **${meta.embed}**${meta.judge ? `, судья **${meta.judge}**` : ''}. Вопросов: ${meta.n}.
${meta.bibleFile ? `Библия: \`${meta.bibleFile}\`${meta.bibleNote ? ` (${meta.bibleNote})` : ''}.` : ''}
Порог запуска: ≥85% верных и 0 галлюцинаций.

| режим | верно | галлюцинации | медиана | p90 | макс | порог |
|---|---|---|---|---|---|---|
${summary}

### По категориям
${head}
${groups('category')}

### По ожиданию
${head}
${groups('expect')}

### По языку
${head}
${groups('lang')}

${modes.map((m) => `## Ошибки: ${m === 'plain' ? 'обычный RAG' : 'RAG + библия'}\n\n${fails(m)}`).join('\n\n')}
`;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(new URL(import.meta.url).pathname), 'eval-gate.ts')) {
  await main();
}

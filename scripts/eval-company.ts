/**
 * Asks a company's bot every question of an eval set over HTTP (the same /api/chat the widget uses) and
 * prints a report. Works against the local app (npm run dev:web) or the deployed site.
 *
 *   npm run eval:company -- [--slug zhpit] [--file data/demo-zhpit/eval.csv] [--url http://localhost:3000] [--out eval-report.md]
 *
 * eval.csv columns: question, expect (ANSWER | HANDOFF | BOT), must_contain ("|"-separated, any of them),
 * lang, source (kb | price | whatsapp | none: where the fact comes from).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parse } from 'csv-parse/sync';

const { values } = parseArgs({
  options: {
    slug: { type: 'string', default: 'zhpit' },
    file: { type: 'string', default: 'data/demo-zhpit/eval.csv' },
    url: { type: 'string', default: process.env.APP_URL ?? 'http://localhost:3000' },
    out: { type: 'string', default: '' },
    delay: { type: 'string', default: '0' }, // ms between questions (rate limits of a free model tier)
  },
});
type Row = { question: string; expect: 'ANSWER' | 'HANDOFF' | 'BOT'; must_contain: string; lang: string; source: string };
const rows = parse(readFileSync(values.file!, 'utf8'), { columns: true, skip_empty_lines: true, trim: true, bom: true }) as Row[];
const norm = (s: string) => s.toLowerCase().replace(/[\s  ]+/g, ' ');

type Res = Row & { ok: boolean; why: string; answer: string; handoff: boolean; model: string; ms: number };
const results: Res[] = [];
for (const r of rows) {
  const t0 = Date.now();
  let j: any = {};
  try {
    const res = await fetch(`${values.url!.replace(/\/+$/, '')}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: values.slug, message: r.question, channel: 'test' }),
      signal: AbortSignal.timeout(180_000),
    });
    j = await res.json();
    if (!res.ok) j = { answer: `HTTP ${res.status}: ${j.error ?? ''}`, handoff: false, reason: 'error' };
  } catch (e) {
    j = { answer: String(e), handoff: false, reason: 'error' };
  }
  const answer = String(j.answer ?? '');
  const handoff = !!j.handoff;
  let ok = false, why = '';
  if (r.expect === 'HANDOFF') { ok = handoff; why = ok ? '' : 'должен был передать человеку'; }
  else if (r.expect === 'BOT') { ok = !handoff && j.reason !== 'error'; why = ok ? '' : 'должен был ответить сам'; }
  else {
    const want = r.must_contain.split('|').map((x) => x.trim()).filter(Boolean);
    const has = !want.length || want.some((w) => norm(answer).includes(norm(w)));
    ok = !handoff && has && j.reason !== 'error';
    why = ok ? '' : handoff ? 'передал человеку' : !has ? `нет «${want.join(' / ')}»` : j.reason;
  }
  results.push({ ...r, ok, why, answer, handoff, model: j.model ?? '', ms: Date.now() - t0 });
  process.stdout.write(ok ? '✓' : '✗');
  if (Number(values.delay) > 0) await new Promise((res) => setTimeout(res, Number(values.delay)));
}
console.log();

const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '—');
const by = (k: keyof Row) => {
  const m = new Map<string, Res[]>();
  for (const r of results) m.set(String(r[k]), [...(m.get(String(r[k])) ?? []), r]);
  return [...m].map(([g, rs]) => `| ${g} | ${rs.filter((x) => x.ok).length}/${rs.length} | ${pct(rs.filter((x) => x.ok).length, rs.length)} |`).join('\n');
};
const okN = results.filter((r) => r.ok).length;
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
const report = `# Eval /${values.slug} — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}

**${okN}/${results.length} (${pct(okN, results.length)})** · median ${(ms[Math.floor(ms.length / 2)] / 1000).toFixed(1)} s · models: ${[...new Set(results.map((r) => r.model).filter(Boolean))].join(', ')}

| expect | ok | % |
|---|---|---|
${by('expect')}

| source | ok | % |
|---|---|---|
${by('source')}

| lang | ok | % |
|---|---|---|
${by('lang')}

## Failures

${results.filter((r) => !r.ok).map((r) => `- **${r.question}** (${r.expect}, ${r.source}): ${r.why}\n  > ${r.answer.replace(/\n+/g, ' ').slice(0, 300)}`).join('\n') || 'none'}
`;
console.log(report);
if (values.out) writeFileSync(values.out, report);

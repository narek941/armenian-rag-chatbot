// Prints SQL that seeds the questionnaire template and a demo company from data/*.csv:
//   node scripts/seed-sql.mjs [slug] [name] > seed.sql   (then run it in the Supabase SQL editor)
import { readFileSync } from 'node:fs';
import { parse } from 'csv-parse/sync';

const slug = process.argv[2] ?? 'hashvapah';
const name = process.argv[3] ?? 'Hashvapah Pro';
const read = (f) => parse(readFileSync(f, 'utf8'), { columns: (h) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, bom: true });
const q = (s) => (s == null || s === '' ? 'null' : `'${String(s).replaceAll("'", "''")}'`);
const t = (s) => `'${String(s ?? '').replaceAll("'", "''")}'`;
const d = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s ?? '') ? `'${s}'` : 'null');

const out = [];
const qn = read('data/questionnaire.csv');
out.push('insert into public.questionnaire_template (sort, topic, question, question_ru) values');
out.push(qn.map((r, i) => `  (${i + 1}, ${t(r.topic)}, ${t(r.question)}, ${t(r.question_ru)})`).join(',\n') + '\non conflict (sort) do nothing;');

out.push(`with c as (
  insert into public.companies (slug, name, about, contact_phone, handoff_text)
  values (${t(slug)}, ${t(name)}, 'Հաշվապահական ծառայություններ ԱՁ-ների և ՍՊԸ-ների համար (դեմո) · Бухгалтерские услуги для ИП и ООО (демо)', '', '')
  on conflict (slug) do nothing returning id)
select 1 from c;`);
const cid = `(select id from public.companies where slug = ${t(slug)})`;
const kb = read('data/kb.csv');
out.push('insert into public.kb_entries (company_id, topic, question, phrasings, answer, source, verified_at) values');
out.push(kb.map((r) => `  (${cid}, ${t(r.topic)}, ${t(r.question)}, ${t(r.phrasings)}, ${t(r.answer)}, ${t(r.source)}, ${d(r.verified_at)})`).join(',\n') + ';');
const pr = read('data/prices.csv');
out.push('insert into public.prices (company_id, item, aliases, price_amd, price_note, source, verified_at) values');
out.push(pr.map((r) => { const n = (r.price_amd ?? '').replace(/[\s,]/g, ''); return `  (${cid}, ${t(r.item)}, ${t(r.aliases)}, ${/^\d+$/.test(n) ? n : 'null'}, ${t(r.price_note)}, ${t(r.source)}, ${d(r.verified_at)})`; }).join(',\n') + ';');
out.push(`insert into public.questionnaire (company_id, topic, question, question_ru, sort)
select ${cid}, topic, question, question_ru, sort from public.questionnaire_template;`);
console.log(out.join('\n\n'));

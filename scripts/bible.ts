/**
 * Runs the teacher on this computer (e.g. Gemma in Ollama on a Mac or vLLM on a GPU server) and saves
 * a new «библия» draft into Supabase. The website never needs to reach your machine.
 *
 *   npm run bible -- <slug> [hy|ru|en]
 *
 * .env: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_EMAIL, SUPABASE_PASSWORD (an owner/admin of
 * the company), and the teacher: TEACHER_PROVIDER=ollama TEACHER_MODEL=gemma4:31b (OLLAMA_URL), or
 * TEACHER_PROVIDER=openai TEACHER_API_BASE=http://localhost:8000/v1 TEACHER_MODEL=... for vLLM.
 * Review and publish the draft in the admin, tab «Библия».
 */
import { config } from '../src/config.js';
import { createTeacher } from '../src/llm/index.js';
import { compileBible, type BibleLang, type BibleSources } from '../src/bible/compile.js';
import { rpc, supabaseEnv } from '../src/saas/supabase.js';

const slug = process.argv[2];
const lang = (['hy', 'ru', 'en'].includes(process.argv[3] ?? '') ? process.argv[3] : 'hy') as BibleLang;
if (!slug) {
  console.error('usage: npm run bible -- <slug> [hy|ru|en]');
  process.exit(1);
}
const sb = supabaseEnv();
if (!sb) throw new Error('set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in .env');
const email = process.env.SUPABASE_EMAIL;
const password = process.env.SUPABASE_PASSWORD;
if (!email || !password) throw new Error('set SUPABASE_EMAIL and SUPABASE_PASSWORD (a company admin) in .env');

const auth = await fetch(`${sb.url}/auth/v1/token?grant_type=password`, {
  method: 'POST',
  headers: { apikey: sb.key, 'content-type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
if (!auth.ok) throw new Error(`sign-in failed: ${auth.status} ${await auth.text()}`);
const jwt = ((await auth.json()) as { access_token: string }).access_token;

const rows = await fetch(`${sb.url}/rest/v1/companies?slug=eq.${encodeURIComponent(slug)}&select=id,name`, {
  headers: { apikey: sb.key, authorization: `Bearer ${jwt}` },
}).then((r) => r.json() as Promise<{ id: string; name: string }[]>);
if (!rows[0]) throw new Error(`company /${slug} not found or you are not its member`);

const teacher = createTeacher();
console.log(`teacher: ${teacher.name} (timeout ${config.TEACHER_TIMEOUT_MS / 1000} s), company: ${rows[0].name}, language: ${lang}`);
const sources = await rpc<BibleSources>(sb, 'bible_sources', { p_company: rows[0].id }, jwt);
const b = await compileBible(teacher, sources, lang);
const saved = await rpc<{ id: string; version: number }>(
  sb,
  'bible_save',
  { p_company: rows[0].id, p_content: b.content, p_origin: 'teacher', p_model: b.model, p_notes: b.notes, p_sources: { ...b.sources, lang, ms: b.ms } },
  jwt,
);
console.log(`saved draft v${saved.version} in ${Math.round(b.ms / 1000)} s, sources ${JSON.stringify(b.sources)}`);
if (b.notes) console.log(`⚠ ${b.notes}`);
console.log(`review and publish: /admin/${slug}#bible`);

/**
 * Serverless /api/chat (Vercel).
 *  - With a company slug (?slug=... or {"slug": ...}): the company's bot, knowledge base in Supabase.
 *  - Without a slug: the original demo, knowledge base bundled from data/*.csv and searched in memory.
 * GET returns the public info for the page (name, greeting, prices, FAQ). Built by scripts/build-vercel.mjs.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import kbCsv from '../../data/kb.csv';
import pricesCsv from '../../data/prices.csv';
import { answerQuestion } from '../rag/answer.js';
import type { Turn } from '../rag/prompt.js';
import { MemoryRetriever } from '../rag/memory.js';
import { config } from '../config.js';
import { parse } from 'csv-parse/sync';
import { KbRow, PriceRow, validateRows } from '../kb/load.js';
import { clientIp, cors, query, rateLimiter, readJson, send } from './http.js';
import { botRpc, botSecret, rateHit, supabaseEnv, type SupabaseEnv } from '../saas/supabase.js';
import { loadCompany, type PublicCompany } from '../saas/company.js';
import { notifyAll } from '../saas/telegram.js';
import { botTurn, embedder, fastLlm, llm, reply } from '../saas/turn.js';
import { reportError } from '../ops/alert.js';

// Public info for the demo page (business name, price list, FAQ topics), straight from the CSVs.
const csvOpts = { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, bom: true };
const site = {
  business: config.BUSINESS_NAME,
  prices: validateRows(PriceRow, parse(pricesCsv, csvOpts), 'prices.csv').map((p) => ({
    item: p.item,
    priceAmd: p.price_amd,
    note: p.price_note,
  })),
  questions: validateRows(KbRow, parse(kbCsv, csvOpts), 'kb.csv').map((r) => ({ topic: r.topic, question: r.question })),
};
const demoTopics = [...new Set(site.questions.map((q) => q.topic))];

let demoRetriever: Promise<MemoryRetriever> | null = null;
const getDemoRetriever = () => {
  demoRetriever ??= MemoryRetriever.fromCsv(kbCsv, pricesCsv, embedder).catch((e) => {
    demoRetriever = null; // retry on the next request
    throw e;
  });
  return demoRetriever;
};

const siteUrl = (req: IncomingMessage) =>
  (process.env.PUBLIC_URL ?? `https://${req.headers['x-forwarded-host'] ?? req.headers.host}`).replace(/\/+$/, '');
const dialogLink = (req: IncomingMessage, c: PublicCompany, conversation?: string) => ({
  text: 'Բացել զրույցը',
  url: `${siteUrl(req)}/admin/${c.slug}#dialogs${conversation ? `/${conversation}` : ''}`,
});

const PER_10MIN = Number(process.env.RATE_LIMIT_PER_10MIN ?? 20);
const COMPANY_PER_HOUR = Number(process.env.RATE_LIMIT_COMPANY_PER_HOUR ?? 500);
const allowed = rateLimiter(PER_10MIN, 600_000);
// The widget's conversation id (crypto.randomUUID or a long random string). Never "wa:..." (WhatsApp dialogs).
const WEB_KEY = /^[A-Za-z0-9_-]{16,100}$/;
const webKey = (v: unknown): string | null => (typeof v === 'string' && WEB_KEY.test(v) ? v : null);

/** Per-visitor limit (this instance + all instances) and a per-company hourly cap that protects the LLM budget. */
async function withinLimits(sb: SupabaseEnv, req: IncomingMessage, scope: string, companyId?: string): Promise<boolean> {
  const ip = clientIp(req);
  if (!allowed(`${scope}:${ip}`)) return false;
  if (!(await rateHit(sb, `ip:${scope}:${ip}`, 600, PER_10MIN))) return false;
  return companyId ? rateHit(sb, `co:${companyId}`, 3600, COMPANY_PER_HOUR) : true;
}
const demoOrigins = process.env.ALLOWED_ORIGINS ?? '*';
const sb = supabaseEnv();

function parseHistory(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t: any) => (t?.role === 'user' || t?.role === 'assistant') && typeof t.content === 'string')
    .slice(-6)
    .map((t: any) => ({ role: t.role, content: String(t.content).slice(0, 1000) }));
}

function publicInfo(c: PublicCompany) {
  return {
    ok: true,
    slug: c.slug,
    business: c.name,
    about: c.about,
    greeting: c.greeting,
    color: c.color,
    contactPhone: c.contactPhone,
    contactEmail: c.contactEmail,
    prices: c.prices,
    questions: c.questions,
  };
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  let body: any = {};
  if (req.method === 'POST') {
    try {
      body = await readJson(req);
    } catch {
      cors(req, res, '*');
      return send(res, 400, { error: 'bad JSON' });
    }
  }
  const slug = String(body.slug ?? query(req).get('slug') ?? '').trim().toLowerCase();

  // ----- company bot -----
  if (slug) {
    if (!sb) {
      cors(req, res, '*');
      return send(res, 503, { error: 'Supabase is not configured on the server' });
    }
    let company: PublicCompany | null;
    try {
      company = await loadCompany(sb, slug);
    } catch (e) {
      await reportError('chat: database', e, { slug });
      cors(req, res, '*');
      return send(res, 502, { error: 'database unavailable' });
    }
    cors(req, res, company?.allowedOrigins ?? '*');
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (!company) return send(res, 404, { error: 'company not found' });
    const q = query(req);
    if (req.method === 'GET' && q.get('conversationId')) {
      // The widget polls for operator replies while a person handles the dialog.
      const key = webKey(q.get('conversationId'));
      if (!key) return send(res, 200, { status: 'bot', messages: [] });
      try {
        const u = await botRpc(sb, 'bot_updates', 'conversation_updates', {
          p_company: company.id, p_key: key, p_after: Math.max(0, Math.trunc(Number(q.get('after') ?? 0)) || 0),
        });
        return send(res, 200, u);
      } catch {
        return send(res, 200, { status: 'bot', messages: [] });
      }
    }
    if (req.method === 'GET') return send(res, 200, publicInfo(company));
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });

    if (body.action === 'contact') {
      // The customer left a phone or email after a hand-off.
      const contact = String(body.contact ?? '').trim().slice(0, 200);
      const name = String(body.name ?? '').trim().slice(0, 100);
      const key = webKey(body.conversationId);
      if (!contact || !key) return send(res, 400, { error: 'contact and conversationId required' });
      if (!(await withinLimits(sb, req, slug))) return send(res, 429, { error: 'Too many requests' });
      const r = await botRpc<{ ok: boolean; conversation?: string; notify?: number[] }>(sb, 'bot_contact', 'conversation_contact', {
        p_company: company.id, p_key: key, p_name: name, p_contact: contact,
      }).catch(() => ({ ok: false }) as { ok: boolean; conversation?: string; notify?: number[] });
      if (r.ok) await notifyAll(r.notify, `📞 ${company.name}՝ հաճախորդը թողել է կոնտակտ\n${name ? name + ', ' : ''}${contact}`, dialogLink(req, company, r.conversation));
      return send(res, r.ok ? 200 : 404, { ok: r.ok });
    }
    const message = String(body.message ?? '').trim();
    if (!message || message.length > 1000) return send(res, 400, { error: 'message must be 1-1000 characters' });
    if (!(await withinLimits(sb, req, slug, company.id))) return send(res, 429, { error: 'Too many questions, try again in a few minutes.' });
    const channel = body.channel === 'test' ? 'test' : 'web';
    const conv = webKey(body.conversationId);
    // With the server secret the conversation so far comes from the database, so the browser cannot
    // put words in the assistant's mouth; the browser's copy is used only for dialogs without an id.
    let history = parseHistory(body.history);
    if (conv && botSecret()) {
      history = parseHistory(await botRpc<unknown>(sb, 'bot_history', 'bot_history', { p_company: company.id, p_key: conv, p_limit: 6 }).catch(() => []));
    }
    const out = await botTurn({ sb, company, channel, key: conv, message, history, dialogLink: (id) => dialogLink(req, company!, id) });
    const { conversation: _c, ...rest } = out;
    return send(res, 200, rest);
  }

  // ----- original CSV demo -----
  cors(req, res, demoOrigins);
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET') return send(res, 200, { ok: true, llm: llm.name, embedder: embedder.name, ...site });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  if (sb ? !(await withinLimits(sb, req, 'demo')) : !allowed(`demo:${clientIp(req)}`)) {
    return send(res, 429, { error: 'Too many questions, try again in a few minutes.' });
  }

  const message = String(body.message ?? '').trim();
  if (!message || message.length > 1000) return send(res, 400, { error: 'message must be 1-1000 characters' });
  try {
    const r = await answerQuestion({ retriever: await getDemoRetriever(), llm, fastLlm, embedder, topics: demoTopics }, message, parseHistory(body.history));
    console.log(JSON.stringify({ q: message, handoff: r.handoff, reason: r.reason, top: r.topScore, ms: r.latencyMs }));
    return send(res, 200, reply(r));
  } catch (e) {
    await reportError('chat', e);
    return send(res, 500, { error: 'internal error' });
  }
}

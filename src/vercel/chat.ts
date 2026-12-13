/**
 * Serverless /api/chat (Vercel).
 *  - With a company slug (?slug=... or {"slug": ...}): the company's bot, knowledge base in Supabase.
 *  - Without a slug: the original demo, knowledge base bundled from data/*.csv and searched in memory.
 * GET returns the public info for the page (name, greeting, prices, FAQ). Built by scripts/build-vercel.mjs.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import kbCsv from '../../data/kb.csv';
import pricesCsv from '../../data/prices.csv';
import { createEmbedder, createFastLlm, createLlm } from '../llm/index.js';
import { answerQuestion, type AnswerResult } from '../rag/answer.js';
import type { Turn } from '../rag/prompt.js';
import { MemoryRetriever } from '../rag/memory.js';
import { config } from '../config.js';
import { parse } from 'csv-parse/sync';
import { KbRow, PriceRow, validateRows } from '../kb/load.js';
import { clientIp, cors, query, rateLimiter, readJson, send } from './http.js';
import { supabaseEnv, rpc } from '../saas/supabase.js';
import { loadBible, loadCompany, SupabaseRetriever, type PublicCompany } from '../saas/company.js';
import { findContact, notifyAll } from '../saas/telegram.js';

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

const llm = createLlm();
const fastLlm = createFastLlm();
const embedder = createEmbedder();
let demoRetriever: Promise<MemoryRetriever> | null = null;
const getDemoRetriever = () => {
  demoRetriever ??= MemoryRetriever.fromCsv(kbCsv, pricesCsv, embedder).catch((e) => {
    demoRetriever = null; // retry on the next request
    throw e;
  });
  return demoRetriever;
};

// Answer cache per serverless instance: the same first question to the same company (and the same
// version of its knowledge base) is answered instantly. Hand-offs and follow-ups are not cached.
const answerCache = new Map<string, { at: number; body: ReturnType<typeof reply> }>();
const CACHE_TTL_MS = 24 * 3600_000;
const cacheKey = (c: PublicCompany, q: string) =>
  c.kbVersion ? `${c.id}|${c.kbVersion}|${q.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}` : '';

async function logChat(row: Record<string, unknown>, model: string | null) {
  if (!sb) return;
  try {
    await rpc(sb, 'log_chat', { ...row, p_model: model });
  } catch {
    // database not migrated yet (no p_model): log without the model
    await rpc(sb, 'log_chat', row).catch((e) => console.error('log_chat failed', e));
  }
}

/** Logs the turn into the dialog (migration 004); falls back to the plain log on an older database. */
async function recordTurn(row: Record<string, unknown>, model: string | null, contact: string): Promise<{ handoff?: boolean; conversation?: string; notify?: number[] }> {
  if (!sb) return {};
  try {
    return await rpc(sb, 'record_turn', { ...row, p_key: row.p_conversation, p_conversation: undefined, p_model: model, p_contact: contact });
  } catch (e) {
    console.error('record_turn failed, using log_chat', (e as Error).message);
    await logChat(row, model);
    return {};
  }
}

const siteUrl = (req: IncomingMessage) =>
  (process.env.PUBLIC_URL ?? `https://${req.headers['x-forwarded-host'] ?? req.headers.host}`).replace(/\/+$/, '');
const dialogLink = (req: IncomingMessage, c: PublicCompany, conversation?: string) => ({
  text: 'Բացել զրույցը',
  url: `${siteUrl(req)}/admin/${c.slug}#dialogs${conversation ? `/${conversation}` : ''}`,
});

const allowed = rateLimiter(Number(process.env.RATE_LIMIT_PER_10MIN ?? 20), 600_000);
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

function reply(r: AnswerResult, extra = '') {
  return {
    answer: r.handoff && extra ? `${r.answer}\n\n${extra}` : r.answer,
    handoff: r.handoff,
    reason: r.reason,
    topScore: r.topScore,
    sources: r.sources,
    latencyMs: r.latencyMs,
    model: r.model ?? null,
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
      console.error(e);
      cors(req, res, '*');
      return send(res, 502, { error: 'database unavailable' });
    }
    cors(req, res, company?.allowedOrigins ?? '*');
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (!company) return send(res, 404, { error: 'company not found' });
    const q = query(req);
    if (req.method === 'GET' && q.get('conversationId')) {
      // The widget polls for operator replies while a person handles the dialog.
      try {
        const u = await rpc(sb, 'conversation_updates', {
          p_company: company.id, p_key: q.get('conversationId')!.slice(0, 100), p_after: Number(q.get('after') ?? 0) || 0,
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
      const key = typeof body.conversationId === 'string' ? body.conversationId.slice(0, 100) : '';
      if (!contact || !key) return send(res, 400, { error: 'contact and conversationId required' });
      if (!allowed(`${slug}:${clientIp(req)}`)) return send(res, 429, { error: 'Too many requests' });
      const r = await rpc<{ ok: boolean; conversation?: string; notify?: number[] }>(sb, 'conversation_contact', {
        p_company: company.id, p_key: key, p_name: name, p_contact: contact,
      }).catch(() => ({ ok: false }) as { ok: boolean; conversation?: string; notify?: number[] });
      if (r.ok) await notifyAll(r.notify, `📞 ${company.name}՝ հաճախորդը թողել է կոնտակտ\n${name ? name + ', ' : ''}${contact}`, dialogLink(req, company, r.conversation));
      return send(res, r.ok ? 200 : 404, { ok: r.ok });
    }
    if (!allowed(`${slug}:${clientIp(req)}`)) return send(res, 429, { error: 'Too many questions, try again in a few minutes.' });

    const message = String(body.message ?? '').trim();
    if (!message || message.length > 1000) return send(res, 400, { error: 'message must be 1-1000 characters' });
    const history = parseHistory(body.history);
    const channel = body.channel === 'test' ? 'test' : 'web';
    const conv = typeof body.conversationId === 'string' ? body.conversationId.slice(0, 100) : null;
    const logRow = (answer: string, r: { handoff: boolean; reason: string; topScore: number | null; sources: { id: string }[]; latencyMs: number }) => ({
      p_company: company!.id, p_channel: channel, p_conversation: conv, p_question: message, p_answer: answer,
      p_handed_off: r.handoff, p_reason: r.reason, p_top: r.topScore, p_sources: r.sources.map((s) => s.id), p_latency: r.latencyMs,
    });

    const contact = findContact(message);

    // An operator is handling this dialog: store the message for them, the bot stays silent.
    if (conv) {
      const st = await rpc<{ status: string; conversation?: string; notify?: number[] }>(sb, 'conversation_inbound', {
        p_company: company.id, p_key: conv, p_text: message, p_contact: contact,
      }).catch(() => ({ status: 'bot' }) as { status: string; conversation?: string; notify?: number[] });
      if (st.status === 'operator') {
        await notifyAll(st.notify, `💬 ${company.name}՝ հաճախորդի նոր հաղորդագրություն\n«${message.slice(0, 500)}»`, dialogLink(req, company, st.conversation));
        return send(res, 200, { answer: null, operator: true, status: 'operator', handoff: false, reason: 'operator', sources: [], latencyMs: 0, model: null });
      }
    }

    const key = history.length ? '' : cacheKey(company, message);
    const hit = key ? answerCache.get(key) : undefined;
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      const body2 = { ...hit.body, latencyMs: 0, model: 'cache' };
      await recordTurn(logRow(body2.answer, body2), 'cache', contact);
      return send(res, 200, body2);
    }

    const topics = [...new Set(company.questions.map((q) => q.topic).filter(Boolean))];
    const bible = await loadBible(sb, company.id);
    const r = await answerQuestion(
      { retriever: new SupabaseRetriever(sb, company.id, company.name), llm, fastLlm, embedder, topics, business: company.name, bible },
      message,
      history,
    );
    const extra = [company.handoffText, company.contactPhone && `☎ ${company.contactPhone}`].filter(Boolean).join('\n');
    const out = reply(r, extra);
    if (key && !r.handoff && r.reason !== 'error') {
      if (answerCache.size > 2000) answerCache.clear();
      answerCache.set(key, { at: Date.now(), body: out });
    }
    const t = await recordTurn(logRow(r.answer, r), r.model ?? null, contact);
    if (t.handoff) {
      await notifyAll(
        t.notify,
        `🙋 ${company.name}՝ բոտը հաճախորդին փոխանցեց օպերատորին\nՀարց՝ «${message.slice(0, 500)}»${contact ? `\nԿոնտակտ՝ ${contact}` : ''}`,
        dialogLink(req, company, t.conversation),
      );
    }
    console.log(JSON.stringify({ slug, model: r.model, q: message, handoff: r.handoff, reason: r.reason, top: r.topScore, ms: r.latencyMs }));
    return send(res, 200, { ...out, status: t.handoff ? 'waiting' : undefined });
  }

  // ----- original CSV demo -----
  cors(req, res, demoOrigins);
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET') return send(res, 200, { ok: true, llm: llm.name, embedder: embedder.name, ...site });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  if (!allowed(clientIp(req))) return send(res, 429, { error: 'Too many questions, try again in a few minutes.' });

  const message = String(body.message ?? '').trim();
  if (!message || message.length > 1000) return send(res, 400, { error: 'message must be 1-1000 characters' });
  try {
    const r = await answerQuestion({ retriever: await getDemoRetriever(), llm, fastLlm, embedder, topics: demoTopics }, message, parseHistory(body.history));
    console.log(JSON.stringify({ q: message, handoff: r.handoff, reason: r.reason, top: r.topScore, ms: r.latencyMs }));
    return send(res, 200, reply(r));
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: 'internal error' });
  }
}

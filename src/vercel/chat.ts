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
import { loadCompany, SupabaseRetriever, type PublicCompany } from '../saas/company.js';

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
    if (req.method === 'GET') return send(res, 200, publicInfo(company));
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    if (!allowed(`${slug}:${clientIp(req)}`)) return send(res, 429, { error: 'Too many questions, try again in a few minutes.' });

    const message = String(body.message ?? '').trim();
    if (!message || message.length > 1000) return send(res, 400, { error: 'message must be 1-1000 characters' });
    const topics = [...new Set(company.questions.map((q) => q.topic).filter(Boolean))];
    const r = await answerQuestion(
      { retriever: new SupabaseRetriever(sb, company.id, company.name), llm, fastLlm, embedder, topics, business: company.name },
      message,
      parseHistory(body.history),
    );
    const extra = [company.handoffText, company.contactPhone && `☎ ${company.contactPhone}`].filter(Boolean).join('\n');
    try {
      const conv = typeof body.conversationId === 'string' ? body.conversationId.slice(0, 100) : null;
      const channel = body.channel === 'test' ? 'test' : 'web';
      await rpc(sb, 'log_chat', {
        p_company: company.id, p_channel: channel, p_conversation: conv, p_question: message, p_answer: r.answer,
        p_handed_off: r.handoff, p_reason: r.reason, p_top: r.topScore, p_sources: r.sources.map((s) => s.id), p_latency: r.latencyMs,
      });
    } catch (e) {
      console.error('log_chat failed', e);
    }
    console.log(JSON.stringify({ slug, model: r.model, q: message, handoff: r.handoff, reason: r.reason, top: r.topScore, ms: r.latencyMs }));
    return send(res, 200, reply(r, extra));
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

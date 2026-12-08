/**
 * Serverless /api/chat for the public demo (Vercel). No Postgres: the knowledge base is bundled
 * from data/*.csv and searched in memory. Configure with the same env vars as .env
 * (LLM_PROVIDER=openai, LLM_API_KEY, ...). Built by scripts/build-vercel.mjs.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import kbCsv from '../../data/kb.csv';
import pricesCsv from '../../data/prices.csv';
import { createEmbedder, createLlm } from '../llm/index.js';
import { answerQuestion } from '../rag/answer.js';
import type { Turn } from '../rag/prompt.js';
import { MemoryRetriever } from '../rag/memory.js';
import { config } from '../config.js';
import { parse } from 'csv-parse/sync';
import { KbRow, PriceRow, validateRows } from '../kb/load.js';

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

const llm = createLlm();
const embedder = createEmbedder();
let retriever: Promise<MemoryRetriever> | null = null;
const getRetriever = () => {
  retriever ??= MemoryRetriever.fromCsv(kbCsv, pricesCsv, embedder).catch((e) => {
    retriever = null; // retry on the next request
    throw e;
  });
  return retriever;
};

// Tiny per-instance rate limit so a public demo key is not burned by one visitor.
const LIMIT = Number(process.env.RATE_LIMIT_PER_10MIN ?? 20);
const hits = new Map<string, number[]>();
function allowed(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 600_000);
  if (recent.length >= LIMIT) return false;
  recent.push(now);
  hits.set(ip, recent);
  return true;
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '*').split(',').map((s) => s.trim());

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 10_000) throw new Error('body too large');
  }
  return data;
}

const topics = [...new Set(site.questions.map((q) => q.topic))];

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const origin = String(req.headers.origin ?? '');
  if (allowedOrigins.includes('*')) res.setHeader('access-control-allow-origin', '*');
  else if (allowedOrigins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
  }
  res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET') return send(res, 200, { ok: true, llm: llm.name, embedder: embedder.name, ...site });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });

  const ip = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || 'unknown';
  if (!allowed(ip)) return send(res, 429, { error: 'Too many questions, try again in a few minutes.' });

  let message = '';
  let history: Turn[] = [];
  try {
    const body = JSON.parse(await readBody(req));
    message = String(body.message ?? '').trim();
    if (Array.isArray(body.history)) {
      history = body.history
        .filter((t: any) => (t?.role === 'user' || t?.role === 'assistant') && typeof t.content === 'string')
        .slice(-6)
        .map((t: any) => ({ role: t.role, content: String(t.content).slice(0, 1000) }));
    }
  } catch {
    return send(res, 400, { error: 'bad JSON' });
  }
  if (!message || message.length > 1000) return send(res, 400, { error: 'message must be 1-1000 characters' });

  try {
    const r = await answerQuestion({ retriever: await getRetriever(), llm, embedder, topics }, message, history);
    console.log(JSON.stringify({ q: message, handoff: r.handoff, reason: r.reason, top: r.topScore, ms: r.latencyMs }));
    return send(res, 200, {
      answer: r.answer,
      handoff: r.handoff,
      reason: r.reason,
      topScore: r.topScore,
      sources: r.sources,
      latencyMs: r.latencyMs,
    });
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: 'internal error' });
  }
}

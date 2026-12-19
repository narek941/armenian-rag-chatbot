/**
 * One customer message to a company's bot, whatever the channel (website widget, WhatsApp, test):
 * operator mode (store for the operator, bot silent) -> answer cache -> bible + RAG answer ->
 * log the turn in the dialog -> Telegram notification on hand-off.
 */
import { createEmbedder, createFastLlm, createLlm } from '../llm/index.js';
import { answerQuestion, type AnswerResult } from '../rag/answer.js';
import type { Turn } from '../rag/prompt.js';
import { botRpc, botSecret, rpc, type SupabaseEnv } from './supabase.js';
import { loadBible, SupabaseRetriever, type PublicCompany } from './company.js';
import { findContact, notifyAll } from './telegram.js';
import { BUSY, deliverSoon, gate } from './billing.js';
import { detectLang } from '../rag/language.js';

export const llm = createLlm();
export const fastLlm = createFastLlm();
export const embedder = createEmbedder();

export type TurnReply = {
  answer: string | null;
  handoff: boolean;
  reason: string;
  topScore: number | null;
  sources: { id: string }[];
  latencyMs: number;
  model: string | null;
  operator?: boolean;
  status?: string;
  conversation?: string;
};

// Answer cache per serverless instance: the same first question to the same company (and the same
// version of its knowledge base) is answered instantly. Hand-offs and follow-ups are not cached.
const answerCache = new Map<string, { at: number; body: TurnReply }>();
const CACHE_TTL_MS = 24 * 3600_000;
const cacheKey = (c: PublicCompany, q: string) =>
  c.kbVersion ? `${c.id}|${c.kbVersion}|${q.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}` : '';

// The company's own handoff text already says who answers and when, so the generic
// "I'll connect you to a colleague" sentence is dropped in front of it.
const CONNECT = /\s*(Հիմա ձեզ կմիացնեմ մեր աշխատակցին, նա շուտով կպատասխանի։|Сейчас подключу нашего сотрудника, он скоро ответит\.|I'll connect you with a colleague[^.]*\.)$/;
export function reply(r: AnswerResult, extra = ''): TurnReply {
  return {
    answer: r.handoff && extra ? `${extra.startsWith('☎') ? r.answer : r.answer.replace(CONNECT, '')}\n\n${extra}` : r.answer,
    handoff: r.handoff,
    reason: r.reason,
    topScore: r.topScore,
    sources: r.sources,
    latencyMs: r.latencyMs,
    model: r.model ?? null,
  };
}

async function logChat(sb: SupabaseEnv, row: Record<string, unknown>, model: string | null) {
  try {
    await rpc(sb, 'log_chat', { ...row, p_model: model });
  } catch {
    // database not migrated yet (no p_model): log without the model
    await rpc(sb, 'log_chat', row).catch((e) => console.error('log_chat failed', e));
  }
}

/** Logs the turn into the dialog (migration 004); falls back to the plain log on an older database. */
async function recordTurn(sb: SupabaseEnv, row: Record<string, unknown>, model: string | null, contact: string): Promise<{ handoff?: boolean; conversation?: string; notify?: number[] }> {
  try {
    return await botRpc(sb, 'bot_record_turn', 'record_turn', { ...row, p_key: row.p_conversation, p_conversation: undefined, p_model: model, p_contact: contact });
  } catch (e) {
    console.error('record_turn failed', (e as Error).message);
    if (botSecret()) return {}; // log_chat is closed to the public after migration 008
    await logChat(sb, row, model);
    return {};
  }
}

export type TurnInput = {
  sb: SupabaseEnv;
  company: PublicCompany;
  channel: string; // web | whatsapp | test
  key: string | null; // conversation key (widget id, "wa:<number>")
  message: string;
  history: Turn[];
  /** Link to the dialog in the admin, for Telegram notifications. */
  dialogLink: (conversation?: string) => { text: string; url: string };
  /** Contact already known (WhatsApp number); otherwise looked for in the message. */
  contact?: string;
};

export async function botTurn(t: TurnInput): Promise<TurnReply> {
  const { sb, company, channel, key, message, history } = t;
  const contact = t.contact || findContact(message);
  const logRow = (answer: string, r: { handoff: boolean; reason: string; topScore: number | null; sources: { id: string }[]; latencyMs: number }) => ({
    p_company: company.id, p_channel: channel, p_conversation: key, p_question: message, p_answer: answer,
    p_handed_off: r.handoff, p_reason: r.reason, p_top: r.topScore, p_sources: r.sources.map((s) => s.id), p_latency: r.latencyMs,
  });

  // An operator is handling this dialog: store the message for them, the bot stays silent.
  if (key) {
    const st = await botRpc<{ status: string; conversation?: string; notify?: number[] }>(sb, 'bot_inbound', 'conversation_inbound', {
      p_company: company.id, p_key: key, p_text: message, p_contact: contact,
    }, { p_channel: channel }).catch(() => ({ status: 'bot' }) as { status: string; conversation?: string; notify?: number[] });
    if (st?.status === 'operator') {
      await notifyAll(st.notify, `💬 ${company.name}՝ հաճախորդի նոր հաղորդագրություն\n«${message.slice(0, 500)}»`, t.dialogLink(st.conversation));
      return { answer: null, operator: true, status: 'operator', handoff: false, reason: 'operator', topScore: null, sources: [], latencyMs: 0, model: null, conversation: st.conversation };
    }
  }

  // Plan limit and suspension: over the limit (or unpaid) the bot does not answer with AI, the
  // message goes to the operators as a hand-off, so no customer is left without a reply.
  const g = await gate(sb, company.id);
  const origin = (() => { try { return new URL(t.dialogLink().url).origin; } catch { return process.env.PUBLIC_URL ?? ''; } })();
  await deliverSoon(sb, origin, g.event);
  if (!g.ok) {
    const extra = [company.handoffText, company.contactPhone && `☎ ${company.contactPhone}`].filter(Boolean).join('\n');
    const answer = BUSY[detectLang(message)] + (extra ? `\n\n${extra}` : '');
    const r = { handoff: true, reason: g.reason, topScore: null, sources: [] as { id: string }[], latencyMs: 0 };
    const rt = await recordTurn(sb, logRow(answer, r), null, contact);
    if (rt.handoff) {
      await notifyAll(
        rt.notify,
        `🙋 ${company.name}՝ նոր հաղորդագրություն (բոտը չի պատասխանում. ${g.reason === 'limit' ? 'ամսական սահմանաչափը սպառված է' : 'փաթեթը վճարված չէ'})\n«${message.slice(0, 500)}»${contact ? `\nԿոնտակտ՝ ${contact}` : ''}`,
        t.dialogLink(rt.conversation),
      );
    }
    console.log(JSON.stringify({ slug: company.slug, channel, billing: g.reason, used: g.used, limit: g.limit }));
    return { answer, handoff: true, reason: g.reason, topScore: null, sources: [], latencyMs: 0, model: null, status: 'waiting', conversation: rt.conversation };
  }

  const ck = history.length ? '' : cacheKey(company, message);
  const hit = ck ? answerCache.get(ck) : undefined;
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    const body = { ...hit.body, latencyMs: 0, model: 'cache' };
    const rt = await recordTurn(sb, logRow(body.answer ?? '', body), 'cache', contact);
    return { ...body, conversation: rt.conversation };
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
  if (ck && !r.handoff && r.reason !== 'error') {
    if (answerCache.size > 2000) answerCache.clear();
    answerCache.set(ck, { at: Date.now(), body: out });
  }
  const rt = await recordTurn(sb, logRow(r.answer, r), r.model ?? null, contact);
  if (rt.handoff) {
    await notifyAll(
      rt.notify,
      `🙋 ${company.name}՝ բոտը հաճախորդին փոխանցեց օպերատորին\nՀարց՝ «${message.slice(0, 500)}»${contact ? `\nԿոնտակտ՝ ${contact}` : ''}`,
      t.dialogLink(rt.conversation),
    );
  }
  console.log(JSON.stringify({ slug: company.slug, channel, model: r.model, q: message, handoff: r.handoff, reason: r.reason, top: r.topScore, ms: r.latencyMs }));
  return { ...out, status: rt.handoff ? 'waiting' : undefined, conversation: rt.conversation };
}

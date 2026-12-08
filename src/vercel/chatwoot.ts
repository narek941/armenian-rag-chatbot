/**
 * Serverless Chatwoot Agent Bot webhook, one URL per company:
 *   https://<deployment>/api/chatwoot?slug=<slug>&secret=<webhook secret from the admin page>
 * Customer messages get a bot answer (or a hand-off to the agents); the first operator reply after
 * a hand-off goes to the company's review queue.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createEmbedder, createLlm } from '../llm/index.js';
import { answerQuestion } from '../rag/answer.js';
import { handOff, sendPrivateNote, sendReply, type ChatwootCfg } from '../chatwoot/client.js';
import { isOperatorReply, MessageCreated, shouldAnswer } from '../chatwoot/webhook.js';
import { rpc, supabaseEnv } from '../saas/supabase.js';
import { loadCompany, SupabaseRetriever } from '../saas/company.js';
import { query, readJson, send } from './http.js';

const llm = createLlm();
const embedder = createEmbedder();
const sb = supabaseEnv();

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  if (!sb) return send(res, 503, { error: 'Supabase is not configured on the server' });
  const q = query(req);
  const slug = String(q.get('slug') ?? '').toLowerCase();
  const secret = String(q.get('secret') ?? '');
  const cfg = await rpc<{ companyId: string; url: string; token: string } | null>(sb, 'chatwoot_config', { p_slug: slug, p_secret: secret });
  if (!cfg) return send(res, 403, { error: 'wrong slug or secret' });

  let ev: MessageCreated;
  try {
    const parsed = MessageCreated.safeParse(await readJson(req, 200_000));
    if (!parsed.success) return send(res, 200, { ignored: true });
    ev = parsed.data;
  } catch {
    return send(res, 400, { error: 'bad JSON' });
  }

  if (isOperatorReply(ev)) {
    await rpc(sb, 'record_operator_reply', {
      p_slug: slug, p_secret: secret, p_conversation: String(ev.conversation.id), p_answer: ev.content!.trim(), p_author: ev.sender?.name ?? '',
    }).catch((e) => console.error('record_operator_reply failed', e));
    return send(res, 200, { ok: true });
  }
  if (!shouldAnswer(ev)) return send(res, 200, { ignored: true });
  if (!cfg.url || !cfg.token) return send(res, 200, { ignored: true, reason: 'Chatwoot URL or bot token not set' });

  const company = await loadCompany(sb, slug);
  if (!company) return send(res, 404, { error: 'company not found' });
  const cw: ChatwootCfg = { url: cfg.url, token: cfg.token };
  const text = ev.content!.trim();
  const topics = [...new Set(company.questions.map((x) => x.topic).filter(Boolean))];
  const r = await answerQuestion({ retriever: new SupabaseRetriever(sb, company.id, company.name), llm, embedder, topics, business: company.name }, text);
  try {
    await sendReply(ev.account.id, ev.conversation.id, r.answer, cw);
    if (r.handoff) {
      await sendPrivateNote(ev.account.id, ev.conversation.id, `🤖 Bot handed off (${r.reason}, top score ${r.topScore?.toFixed(2) ?? '-'}). Customer asked: "${text}"`, cw);
      await handOff(ev.account.id, ev.conversation.id, cw);
    }
  } catch (e) {
    console.error('chatwoot reply failed', e);
  }
  await rpc(sb, 'log_chat', {
    p_company: company.id, p_channel: 'chatwoot', p_conversation: String(ev.conversation.id), p_question: text, p_answer: r.answer,
    p_handed_off: r.handoff, p_reason: r.reason, p_top: r.topScore, p_sources: r.sources.map((s) => s.id), p_latency: r.latencyMs,
  }).catch((e) => console.error('log_chat failed', e));
  return send(res, 200, { ok: true, handoff: r.handoff });
}

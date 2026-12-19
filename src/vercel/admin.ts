/**
 * Serverless /api/admin: work that needs the LLM key and so cannot run in the browser.
 *   POST {action: "reindex", companyId}  with "Authorization: Bearer <Supabase access token>"
 *   POST {action: "telegram_link", companyId}  -> t.me link that subscribes an operator's chat
 *   POST {action: "telegram_test", companyId}  -> test notification to the linked chats
 *   POST {action: "bible_generate", companyId, lang}  -> the teacher model writes a new «библия» draft
 *   POST {action: "operator_send", companyId, conversationId, text}  -> operator reply (to WhatsApp / Telegram too)
 *   POST {action: "tgbot_connect", companyId, token}  -> connects the company's own Telegram bot (getMe + setWebhook)
 *   POST {action: "tgbot_disconnect", companyId}  -> removes the webhook and the stored token
 * Embeds the company's new or changed phrasings and prices and saves the vectors. Runs as the
 * signed-in user: the database functions check that the user is an owner/admin of that company.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createEmbedder, createTeacher } from '../llm/index.js';
import { compileBible, type BibleLang, type BibleSources } from '../bible/compile.js';
import { config } from '../config.js';
import { getUser, rateHit, rpc, supabaseEnv, SupabaseError } from '../saas/supabase.js';
import { readJson, send } from './http.js';
import { botUsername, ensureWebhook, notifyAll, telegramToken } from '../saas/telegram.js';
import { sendText, type WaCreds } from '../saas/whatsapp.js';
import { botIdOf, deleteWebhook, getMe, newWebhookSecret, sendPlain, setWebhook, TgError, type TgBotCreds } from '../saas/tgbot.js';
import { reportError } from '../ops/alert.js';

const embedder = createEmbedder();
const sb = supabaseEnv();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  if (!sb) return send(res, 503, { error: 'Supabase is not configured on the server' });
  const jwt = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const user = await getUser(sb, jwt);
  if (!user) return send(res, 401, { error: 'sign in again' });

  let body: any;
  try {
    body = await readJson(req, 20_000);
  } catch {
    return send(res, 400, { error: 'bad JSON' });
  }
  const companyId = String(body.companyId ?? '');
  if (!UUID.test(companyId)) return send(res, 400, { error: 'companyId required' });

  // Actions that spend the LLM budget or send messages are limited per user (all instances).
  const limits: Record<string, [number, number]> = { bible_generate: [10, 3600], reindex: [60, 3600], telegram_test: [10, 3600], operator_send: [300, 3600] };
  const lim = limits[String(body.action)];
  if (lim && !(await rateHit(sb, `admin:${body.action}:${user.id}`, lim[1], lim[0]))) {
    return send(res, 429, { error: 'Չափազանց շատ հարցումներ, փորձեք մի փոքր ուշ։' });
  }

  if (body.action === 'reindex') {
    const started = Date.now();
    let done = 0;
    try {
      // Batches until nothing is left or time runs short (the function has 60 s).
      while (Date.now() - started < 40_000) {
        const items = await rpc<{ kind: string; id: string; text: string }[]>(sb, 'pending_embeddings', { p_company: companyId, p_limit: 100 }, jwt);
        if (!items.length) break;
        const vecs = await embedder.embed(items.map((i) => i.text));
        if (vecs[0] && vecs[0].length !== config.EMBED_DIM) throw new Error(`embedding has ${vecs[0].length} dims, expected ${config.EMBED_DIM}`);
        done += await rpc<number>(
          sb,
          'save_embeddings',
          { p_company: companyId, p_items: items.map((it, i) => ({ kind: it.kind, id: it.id, e: `[${vecs[i].join(',')}]` })) },
          jwt,
        );
        if (items.length < 100) break;
      }
      const left = await rpc<unknown[]>(sb, 'pending_embeddings', { p_company: companyId, p_limit: 500 }, jwt);
      return send(res, 200, { ok: true, embedded: done, pending: left.length, ms: Date.now() - started });
    } catch (e) {
      const status = e instanceof SupabaseError && (e.status === 401 || e.status === 403) ? 403 : 500;
      if (status === 500) await reportError('admin', e);
      else console.error(e);
      return send(res, status, { error: (e as Error).message.slice(0, 300) });
    }
  }
  if (body.action === 'telegram_link' || body.action === 'telegram_test') {
    const token = telegramToken();
    if (!token) return send(res, 503, { error: 'TELEGRAM_BOT_TOKEN is not set on the server' });
    try {
      if (body.action === 'telegram_test') {
        const chats = await rpc<number[]>(sb, 'telegram_chats_admin', { p_company: companyId }, jwt);
        const sent = await notifyAll(chats, '🔔 Փորձնական ծանուցում՝ Telegram-ը միացված է։');
        return send(res, 200, { ok: true, sent });
      }
      const code = await rpc<string>(sb, 'telegram_new_link', { p_company: companyId }, jwt);
      const host = process.env.PUBLIC_URL ?? `https://${req.headers['x-forwarded-host'] ?? req.headers.host}`;
      await ensureWebhook(token, `${host.replace(/\/+$/, '')}/api/telegram`);
      return send(res, 200, { ok: true, url: `https://t.me/${await botUsername(token)}?start=${code}` });
    } catch (e) {
      const status = e instanceof SupabaseError && (e.status === 401 || e.status === 403) ? 403 : 500;
      if (status === 500) await reportError('admin', e);
      else console.error(e);
      return send(res, status, { error: (e as Error).message.slice(0, 300) });
    }
  }
  if (body.action === 'bible_generate') {
    const lang: BibleLang = body.lang === 'ru' || body.lang === 'en' ? body.lang : 'hy';
    try {
      const sources = await rpc<BibleSources>(sb, 'bible_sources', { p_company: companyId }, jwt);
      const b = await compileBible(createTeacher(), sources, lang);
      const saved = await rpc<{ id: string; version: number }>(
        sb,
        'bible_save',
        { p_company: companyId, p_content: b.content, p_origin: 'teacher', p_model: b.model, p_notes: b.notes, p_sources: { ...b.sources, lang, ms: b.ms } },
        jwt,
      );
      return send(res, 200, { ok: true, ...saved, notes: b.notes, model: b.model, ms: b.ms });
    } catch (e) {
      const status = e instanceof SupabaseError && (e.status === 401 || e.status === 403) ? 403 : 500;
      if (status === 500) await reportError('admin', e);
      else console.error(e);
      return send(res, status, { error: (e as Error).message.slice(0, 300) });
    }
  }
  if (body.action === 'operator_send') {
    // An operator answers from the inbox. The reply is stored as the signed-in user (operator_reply checks
    // the role); for a WhatsApp or Telegram dialog it is also sent to the customer there.
    const conversationId = String(body.conversationId ?? '');
    const text = String(body.text ?? '').trim();
    if (!UUID.test(conversationId) || !text || text.length > 4000) return send(res, 400, { error: 'conversationId and text (1-4000 characters) required' });
    try {
      const id = await rpc<number>(sb, 'operator_reply', { p_conversation: conversationId, p_text: text }, jwt);
      const wa = await rpc<{ company_id: string; to: string } | null>(sb, 'whatsapp_operator_target', { p_conversation: conversationId }, jwt).catch(() => null);
      if (wa) {
        const creds = await rpc<(WaCreds & { enabled: boolean }) | null>(sb, 'whatsapp_credentials', { p_secret: process.env.WHATSAPP_SECRET ?? '', p_company: wa.company_id });
        if (!creds?.enabled) return send(res, 409, { error: 'WhatsApp-ը միացված չէ այս ընկերության համար' });
        const wamid = await sendText(creds, wa.to, text.slice(0, 4096));
        return send(res, 200, { ok: true, id, channel: 'whatsapp', wamid });
      }
      const tg = await rpc<{ company_id: string; chat_id: number } | null>(sb, 'tgbot_operator_target', { p_conversation: conversationId }, jwt).catch(() => null);
      if (tg) {
        const creds = await rpc<(TgBotCreds & { enabled: boolean }) | null>(sb, 'tgbot_credentials', { p_secret: process.env.TELEGRAM_SECRET ?? '', p_company: tg.company_id });
        if (!creds?.token) return send(res, 409, { error: 'Telegram բոտը միացված չէ այս ընկերության համար' });
        const messageId = await sendPlain(creds.token, Number(tg.chat_id), text);
        return send(res, 200, { ok: true, id, channel: 'telegram', messageId });
      }
      return send(res, 200, { ok: true, id, channel: 'web' });
    } catch (e) {
      const status = e instanceof SupabaseError && (e.status === 401 || e.status === 403) ? 403 : 500;
      if (status === 500) await reportError('admin', e);
      else console.error(e);
      return send(res, status, { error: tgHint(e) });
    }
  }
  if (body.action === 'tgbot_connect' || body.action === 'tgbot_disconnect') {
    const secret = process.env.TELEGRAM_SECRET ?? '';
    if (!secret) return send(res, 503, { error: 'Սերվերում TELEGRAM_SECRET-ը նշված չէ' });
    try {
      if (body.action === 'tgbot_disconnect') {
        const token = await rpc<string | null>(sb, 'tgbot_delete', { p_secret: secret, p_company: companyId }, jwt);
        if (token) await deleteWebhook(token).catch((e) => console.error('deleteWebhook', e.message));
        return send(res, 200, { ok: true });
      }
      const token = String(body.token ?? '').trim();
      const botId = botIdOf(token);
      if (!botId) return send(res, 400, { error: 'Սա BotFather-ի token չէ։ Այն այսպիսին է՝ 123456789:AA…' });
      const me = await getMe(token);
      if (!me.is_bot || me.id !== botId) return send(res, 400, { error: 'Token-ը չի համապատասխանում բոտին' });
      const hookSecret = newWebhookSecret();
      // Stored first: the webhook may fire as soon as it is set, and must find the new secret.
      const saved = await rpc(sb, 'tgbot_save', { p_secret: secret, p_company: companyId, p_bot_id: botId, p_username: me.username, p_token: token, p_webhook_secret: hookSecret }, jwt);
      const host = (process.env.PUBLIC_URL ?? `https://${req.headers['x-forwarded-host'] ?? req.headers.host}`).replace(/\/+$/, '');
      await setWebhook(token, `${host}/api/tgbot?bot=${botId}`, hookSecret);
      return send(res, 200, { ok: true, bot: saved });
    } catch (e) {
      const status = e instanceof SupabaseError && (e.status === 401 || e.status === 403) ? 403 : e instanceof TgError ? 400 : 500;
      if (status === 500) await reportError('admin', e);
      else console.error(e);
      return send(res, status, { error: tgHint(e) });
    }
  }
  return send(res, 400, { error: 'unknown action' });
}

/** Armenian text for the errors an admin can fix. */
function tgHint(e: unknown): string {
  const m = (e as Error).message ?? '';
  if (e instanceof TgError && /401|Unauthorized/i.test(m)) return 'Telegram-ը չընդունեց token-ը։ Ստուգեք այն @BotFather-ում (/token)։';
  if (e instanceof TgError && /403|blocked/i.test(m)) return 'Հաճախորդը արգելափակել է բոտը, հաղորդագրությունը չհասավ։';
  if (/another company/.test(m)) return 'Այս բոտն արդեն միացված է այլ ընկերության։';
  return m.slice(0, 300);
}

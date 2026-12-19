/**
 * Serverless /api/tgbot?bot=<bot id>: webhook of a company's own Telegram bot.
 * The admin connects the bot (/api/admin action "tgbot_connect"): we store the token and call
 * setWebhook with a random secret that Telegram sends back in X-Telegram-Bot-Api-Secret-Token.
 * Each customer message is answered by the same bot as the website chat (bible + knowledge base) and
 * sent back through the company's bot; the dialog appears in the admin inbox, and an operator's reply
 * goes back to Telegram (see /api/admin action "operator_send").
 * Env: TELEGRAM_SECRET (= platform_secrets 'telegram', created by the migration).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { query, readJson, send } from './http.js';
import { rpc, supabaseEnv } from '../saas/supabase.js';
import { loadCompany } from '../saas/company.js';
import { botTurn } from '../saas/turn.js';
import { MEDIA_REPLY, parseUpdate, sameSecret, sendHtml, tgKey, toTelegramHtml, typing, type TgInbound } from '../saas/tgbot.js';
import type { Turn } from '../rag/prompt.js';

const sb = supabaseEnv();
const secret = () => process.env.TELEGRAM_SECRET ?? '';

type Route = { company_id: string; slug: string; bot_id: number; username: string; token: string; webhook_secret: string; enabled: boolean };

const siteUrl = (req: IncomingMessage) =>
  (process.env.PUBLIC_URL ?? `https://${req.headers['x-forwarded-host'] ?? req.headers.host}`).replace(/\/+$/, '');

// Telegram re-delivers an update it thinks failed: answer each update once per instance.
const seen = new Map<string, number>();
export function firstTime(id: string): boolean {
  const now = Date.now();
  if (seen.has(id)) return false;
  seen.set(id, now);
  if (seen.size > 5000) for (const [k, t] of seen) if (now - t > 3600_000) seen.delete(k);
  return true;
}

// Looked up on every update (no cache): a paused, reconnected or removed bot takes effect at once.
const route = (botId: number) => rpc<Route | null>(sb!, 'tgbot_route', { p_secret: secret(), p_bot_id: botId });

async function handleMessage(req: IncomingMessage, r: Route, m: TgInbound) {
  const company = await loadCompany(sb!, r.slug);
  if (!company) return;
  if (m.kind === 'start') {
    const hello = company.greeting || `Բարև ձեզ։ Ես «${company.name}»-ի օգնականն եմ։ Ինչո՞վ կարող եմ օգնել։`;
    await sendHtml(r.token, m.chatId, toTelegramHtml(hello));
    return;
  }
  if (m.kind === 'media') {
    await sendHtml(r.token, m.chatId, MEDIA_REPLY, m.messageId);
    return;
  }
  const key = tgKey(m.chatId);
  await typing(r.token, m.chatId);
  const history = await rpc<Turn[]>(sb!, 'tgbot_history', { p_secret: secret(), p_company: company.id, p_key: key, p_limit: 6 }).catch(() => []);
  const out = await botTurn({
    sb: sb!, company, channel: 'telegram', key, message: m.text, history, contact: m.username ? `@${m.username}` : '',
    dialogLink: (id) => ({ text: 'Բացել զրույցը', url: `${siteUrl(req)}/admin/${company.slug}#dialogs${id ? `/${id}` : ''}` }),
  });
  await rpc(sb!, 'tgbot_customer', { p_secret: secret(), p_company: company.id, p_key: key, p_name: m.name, p_username: m.username }).catch((e) =>
    console.error('tgbot_customer', e.message),
  );
  if (out.answer) await sendHtml(r.token, m.chatId, toTelegramHtml(out.answer), m.messageId);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  if (!sb) return send(res, 503, { error: 'Supabase is not configured on the server' });
  if (!secret()) return send(res, 503, { error: 'TELEGRAM_SECRET is not set' });
  const botId = Number(query(req).get('bot'));
  if (!Number.isSafeInteger(botId) || botId <= 0) return send(res, 404, { error: 'unknown bot' });

  const r = await route(botId).catch((e) => {
    console.error('tgbot_route', e.message);
    return undefined;
  });
  // Database down: a non-200 makes Telegram retry later instead of losing the message.
  if (r === undefined) return send(res, 503, { error: 'try later' });
  if (!r || !sameSecret(req.headers['x-telegram-bot-api-secret-token'], r.webhook_secret)) return send(res, 403, { error: 'forbidden' });

  let update: any;
  try {
    update = await readJson(req, 200_000);
  } catch {
    return send(res, 200, { ok: true });
  }
  const m = parseUpdate(update);
  if (m && r.enabled && firstTime(`${botId}:${m.updateId}`)) {
    try {
      await handleMessage(req, r, m);
    } catch (e) {
      console.error('tgbot message failed', (e as Error).message);
    }
  }
  // Always 200 once the update is ours: Telegram would retry the same update again and again.
  return send(res, 200, { ok: true });
}

/**
 * Serverless /api/telegram: webhook of the operators' notification bot.
 * "/start <code>" (from the link in the admin) subscribes the chat to the company's hand-offs.
 * Operators answer customers in the admin's «Диалоги» tab; the bot itself only notifies.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { botRpc, supabaseEnv } from '../saas/supabase.js';
import { sendText, telegramToken, webhookSecret } from '../saas/telegram.js';
import { readJson, send } from './http.js';
import { reportError } from '../ops/alert.js';

const sb = supabaseEnv();

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const token = telegramToken();
  if (req.method !== 'POST' || !token || !sb) return send(res, 404, { error: 'not found' });
  if (req.headers['x-telegram-bot-api-secret-token'] !== webhookSecret(token)) return send(res, 403, { error: 'forbidden' });

  let update: any;
  try {
    update = await readJson(req, 100_000);
  } catch {
    return send(res, 200, { ok: true });
  }
  const msg = update?.message;
  const chatId = Number(msg?.chat?.id);
  const text = String(msg?.text ?? '').trim();
  if (!Number.isFinite(chatId) || !text) return send(res, 200, { ok: true });

  const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || msg.from?.username || '';
  const code = text.match(/^\/start\s+([a-f0-9]{16,64})$/i)?.[1];
  let reply = 'Այս բոտը ծանուցում է ուղարկում, երբ չաթ-բոտը հաճախորդին փոխանցում է օպերատորին։ Հաճախորդին պատասխանեք ադմին վահանակի «Զրույցներ» բաժնում։\n\nՄիանալու համար բացեք հղումը ադմին վահանակից՝ «Եթե բոտը չգիտի» → «Միացնել Telegram»։';
  if (code) {
    const r = await botRpc<{ ok: boolean; company?: string }>(sb, 'bot_telegram_link', 'telegram_link', { p_code: code, p_chat_id: chatId, p_name: name }).catch((e) => {
      void reportError('telegram: link', e);
      return { ok: false } as { ok: boolean; company?: string };
    });
    reply = r.ok
      ? `✅ Պատրաստ է։ Այստեղ կգան ծանուցումներ «${r.company}» ընկերության այն հաճախորդների մասին, որոնց բոտը փոխանցել է օպերատորին։`
      : 'Հղումը հնացել է կամ սխալ է։ Ստեղծեք նորը ադմին վահանակում՝ «Եթե բոտը չգիտի» → «Միացնել Telegram»։';
  }
  await sendText(token, chatId, reply).catch((e) => console.error(e));
  return send(res, 200, { ok: true });
}

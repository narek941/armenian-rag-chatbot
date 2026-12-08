/**
 * Serverless /api/telegram: webhook of the operators' notification bot.
 * "/start <code>" (from the link in the admin) subscribes the chat to the company's hand-offs.
 * Operators answer customers in the admin's «Диалоги» tab; the bot itself only notifies.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { rpc, supabaseEnv } from '../saas/supabase.js';
import { sendText, telegramToken, webhookSecret } from '../saas/telegram.js';
import { readJson, send } from './http.js';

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
  let reply = 'Этот бот присылает уведомления, когда чат-бот передаёт клиента оператору. Отвечать клиенту нужно в админке, во вкладке «Диалоги».\n\nЧтобы подключиться, откройте ссылку из админки: вкладка «Если бот не знает» → «Подключить Telegram».';
  if (code) {
    const r = await rpc<{ ok: boolean; company?: string }>(sb, 'telegram_link', { p_code: code, p_chat_id: chatId, p_name: name }).catch((e) => {
      console.error(e);
      return { ok: false } as { ok: boolean; company?: string };
    });
    reply = r.ok
      ? `✅ Готово. Сюда будут приходить уведомления о клиентах компании «${r.company}», которых бот передал оператору.`
      : 'Ссылка устарела или неверна. Создайте новую в админке: «Если бот не знает» → «Подключить Telegram».';
  }
  await sendText(token, chatId, reply).catch((e) => console.error(e));
  return send(res, 200, { ok: true });
}

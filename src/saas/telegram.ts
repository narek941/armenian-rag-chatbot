/**
 * Telegram notifications for operators. One platform bot (TELEGRAM_BOT_TOKEN, made with @BotFather)
 * serves every company: an operator links their chat by opening t.me/<bot>?start=<code> from the
 * admin, and then gets a message whenever the bot hands a customer off.
 */
import { createHash } from 'node:crypto';

const API = 'https://api.telegram.org';

export const telegramToken = () => process.env.TELEGRAM_BOT_TOKEN ?? '';

/** Secret Telegram sends back in X-Telegram-Bot-Api-Secret-Token: derived from the token, no extra env. */
export const webhookSecret = (token: string) => createHash('sha256').update(`webhook:${token}`).digest('hex').slice(0, 48);

async function tg<T>(token: string, method: string, body: Record<string, unknown>, timeoutMs = 4000): Promise<T> {
  const res = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(`telegram ${method}: ${j.description ?? res.status}`);
  return j.result as T;
}

let botName: string | null = null;
export async function botUsername(token: string): Promise<string> {
  botName ??= (await tg<{ username: string }>(token, 'getMe', {})).username;
  return botName;
}

/** Points the bot's webhook at this deployment (only when it points somewhere else). */
export async function ensureWebhook(token: string, url: string) {
  const info = await tg<{ url: string }>(token, 'getWebhookInfo', {});
  if (info.url === url) return;
  await tg(token, 'setWebhook', { url, secret_token: webhookSecret(token), allowed_updates: ['message'] });
}

export async function sendText(token: string, chatId: number, text: string, button?: { text: string; url: string }) {
  return tg(token, 'sendMessage', {
    chat_id: chatId,
    text: text.slice(0, 4000),
    link_preview_options: { is_disabled: true },
    ...(button ? { reply_markup: { inline_keyboard: [[button]] } } : {}),
  });
}

/** Sends to every chat; never throws (a notification must not break the customer's answer). */
export async function notifyAll(chatIds: unknown, text: string, button?: { text: string; url: string }) {
  const token = telegramToken();
  const ids = Array.isArray(chatIds) ? chatIds.map(Number).filter(Number.isFinite) : [];
  if (!token || !ids.length) return 0;
  const results = await Promise.allSettled(ids.map((id) => sendText(token, id, text, button)));
  results.forEach((r) => r.status === 'rejected' && console.error('telegram notify failed', r.reason));
  return results.filter((r) => r.status === 'fulfilled').length;
}

const PHONE = /(?:\+?374|\b0)[\s\-()]*[1-9]\d[\s\-()]*\d{2,3}[\s\-]*\d{2,3}(?:[\s\-]*\d{2,3})?/;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;
/** A phone number (Armenian format) or an email the customer typed in a message, if any. */
export function findContact(text: string): string {
  const e = text.match(EMAIL)?.[0];
  const p = text.match(PHONE)?.[0]?.trim();
  return [p, e].filter(Boolean).join(', ').slice(0, 200);
}

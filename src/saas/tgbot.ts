/**
 * The company's own Telegram bot (customer channel). The company makes a bot with @BotFather and
 * pastes its token in the admin; we check it with getMe, store it and point the bot's webhook at
 * /api/tgbot?bot=<bot id>. Customers write to that bot, the same pipeline as the website chat answers,
 * the dialog lands in the inbox and an operator's reply is sent back through the same bot.
 *
 * Not to be confused with src/saas/telegram.ts: that is the one platform bot that only notifies
 * operators about hand-offs.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

export const TG_API = () => (process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org').replace(/\/+$/, '');

export type TgInbound = {
  updateId: number;
  chatId: number;
  messageId: number;
  name: string; // first + last name of the customer
  username: string; // @username without the @, may be empty
  text: string; // empty for media without a caption
  kind: 'text' | 'start' | 'media';
};

export type TgBotCreds = { bot_id: number; username: string; token: string };

/** BotFather token: "<bot id>:<35 chars>". */
export const TOKEN_RE = /^(\d{5,15}):[A-Za-z0-9_-]{30,50}$/;
export const botIdOf = (token: string): number | null => {
  const m = token.trim().match(TOKEN_RE);
  return m ? Number(m[1]) : null;
};

/** Secret Telegram sends back in X-Telegram-Bot-Api-Secret-Token (1-256 chars of A-Z a-z 0-9 _ -). */
export const newWebhookSecret = () => randomBytes(24).toString('hex');

export function sameSecret(a: unknown, b: string): boolean {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(b);
  return b.length >= 16 && x.length === y.length && timingSafeEqual(x, y);
}

/** A customer's message from a webhook update. Only private chats; edits, channels and groups are skipped. */
export function parseUpdate(u: any): TgInbound | null {
  const m = u?.message;
  if (!m || m.chat?.type !== 'private' || m.from?.is_bot) return null;
  const chatId = Number(m.chat.id);
  if (!Number.isSafeInteger(chatId)) return null;
  const raw = String(m.text ?? m.caption ?? '').trim();
  const kind: TgInbound['kind'] = /^\/start(@\w+)?(\s|$)/.test(raw) ? 'start' : raw ? 'text' : 'media';
  return {
    updateId: Number(u.update_id ?? 0),
    chatId,
    messageId: Number(m.message_id ?? 0),
    name: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ').slice(0, 100),
    username: String(m.from?.username ?? '').slice(0, 64),
    text: kind === 'text' ? raw.slice(0, 1000) : '',
    kind,
  };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The bot's answer for Telegram (parse_mode HTML): no source footer, **bold** and [links](url) kept, 4096 limit. */
export function toTelegramHtml(answer: string): string {
  const cut = answer.search(/\n\n(Աղբյուր|Aghbyur|Источник|Source)/);
  let t = esc((cut >= 0 ? answer.slice(0, cut) : answer).trim());
  t = t
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s"]+)\)/g, (_, label, url) => `<a href="${url.replace(/"/g, '%22')}">${label}</a>`);
  // A cut in the middle of a tag would make Telegram reject the message: cut plain text instead.
  return t.length <= 4096 ? t : esc((cut >= 0 ? answer.slice(0, cut) : answer).trim().replace(/\*\*/g, '')).slice(0, 4096);
}

/** Conversation key in the dialogs table: one dialog per customer chat with the company's bot. */
export const tgKey = (chatId: number) => `tg:${chatId}`;

export async function tgCall<T>(token: string, method: string, body: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
  const res = await fetch(`${TG_API()}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!j.ok) throw new TgError(res.status, `telegram ${method}: ${j.description ?? res.status}`);
  return j.result as T;
}

export class TgError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const getMe = (token: string) => tgCall<{ id: number; is_bot: boolean; username: string; first_name: string }>(token, 'getMe', {});

export async function setWebhook(token: string, url: string, secret: string) {
  await tgCall(token, 'setWebhook', { url, secret_token: secret, allowed_updates: ['message'], drop_pending_updates: true, max_connections: 20 });
}

export const deleteWebhook = (token: string) => tgCall(token, 'deleteWebhook', { drop_pending_updates: false });

export const typing = (token: string, chatId: number) =>
  tgCall(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }, 4000).catch(() => undefined);

/** Sends HTML text; if Telegram rejects the markup, sends the same text without it. */
export async function sendHtml(token: string, chatId: number, html: string, replyTo?: number): Promise<number> {
  const base = { chat_id: chatId, link_preview_options: { is_disabled: true }, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) };
  try {
    return (await tgCall<{ message_id: number }>(token, 'sendMessage', { ...base, text: html, parse_mode: 'HTML' })).message_id;
  } catch (e) {
    if (!(e instanceof TgError) || e.status !== 400) throw e;
    const plain = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    return (await tgCall<{ message_id: number }>(token, 'sendMessage', { ...base, text: plain.slice(0, 4096) })).message_id;
  }
}

/** Operator text goes as is (no markup). */
export const sendPlain = (token: string, chatId: number, text: string) =>
  tgCall<{ message_id: number }>(token, 'sendMessage', { chat_id: chatId, text: text.slice(0, 4096), link_preview_options: { is_disabled: true } }).then((r) => r.message_id);

export const MEDIA_REPLY = 'Առայժմ հասկանում եմ միայն տեքստային հաղորդագրություններ։ Խնդրում եմ, գրեք ձեր հարցը տեքստով։';

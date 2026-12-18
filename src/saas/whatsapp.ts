/**
 * WhatsApp Cloud API (Meta Graph API v23.0): parse the webhook, check its signature, send text.
 * The Graph base URL is per company, so the same code talks to Meta (https://graph.facebook.com/v23.0)
 * or to a local mock of the Cloud API (e.g. ama4devs whatsapp-mock: http://localhost:3010/v23.0).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type WaInbound = {
  phoneNumberId: string; // the company's number (metadata.phone_number_id)
  from: string; // customer's WhatsApp id (digits, international)
  name: string; // customer's profile name
  id: string; // message id (wamid...)
  text: string;
  timestamp: number;
};

export type WaCreds = { graph_url: string; phone_number_id: string; access_token: string };

/** Text messages from a webhook body; button and list replies count as text, other types are skipped. */
export function parseWebhook(body: any): WaInbound[] {
  const out: WaInbound[] = [];
  if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return out;
  for (const entry of body.entry) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (change?.field !== 'messages' || !v?.messages) continue;
      const phoneNumberId = String(v.metadata?.phone_number_id ?? '');
      const names = new Map<string, string>((v.contacts ?? []).map((c: any) => [String(c.wa_id), String(c.profile?.name ?? '')]));
      for (const m of v.messages) {
        const text =
          m.type === 'text' ? m.text?.body
          : m.type === 'interactive' ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title)
          : m.type === 'button' ? m.button?.text
          : null;
        if (!text || !m.from) continue;
        out.push({
          phoneNumberId,
          from: String(m.from).replace(/\D/g, ''),
          name: names.get(String(m.from)) ?? '',
          id: String(m.id ?? ''),
          text: String(text).trim().slice(0, 1000),
          timestamp: Number(m.timestamp ?? 0),
        });
      }
    }
  }
  return out;
}

/** x-hub-signature-256 = "sha256=" + HMAC-SHA256(app secret, raw body). */
export function validSignature(raw: string, header: string | undefined, appSecret: string): boolean {
  const sig = String(header ?? '').replace(/^sha256=/, '');
  if (!sig || !appSecret) return false;
  const want = createHmac('sha256', appSecret).update(raw).digest('hex');
  return sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}

/** The bot's answer without the source footer and Markdown links, cut to WhatsApp's 4096 limit. */
export function toWhatsAppText(answer: string): string {
  const cut = answer.search(/\n\n(Աղբյուր|Aghbyur|Источник|Source)/);
  let t = cut >= 0 ? answer.slice(0, cut) : answer;
  t = t.replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1: $2');
  return t.trim().slice(0, 4096);
}

/**
 * The Graph API base URL a company saved, if the server may call it. Only Meta's host, unless
 * WHATSAPP_ALLOW_CUSTOM_GRAPH=1 (local mock): otherwise a company could point the server at any
 * address, internal ones included.
 */
export function graphBase(graphUrl: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = String(graphUrl ?? '').replace(/\/+$/, '');
  if (/^(1|true|yes)$/i.test(env.WHATSAPP_ALLOW_CUSTOM_GRAPH ?? '')) return base;
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new Error('whatsapp: bad graph_url');
  }
  if (u.protocol !== 'https:' || u.hostname !== 'graph.facebook.com' || u.port || u.username || u.password) {
    throw new Error('whatsapp: graph_url must be https://graph.facebook.com/... (set WHATSAPP_ALLOW_CUSTOM_GRAPH=1 for a local mock)');
  }
  return base;
}

/** Customer numbers are digits only (international format, no "+"). */
const WA_TO = /^[0-9]{5,20}$/;

export async function sendText(c: WaCreds, to: string, text: string, replyTo?: string): Promise<string> {
  if (!WA_TO.test(to)) throw new Error('whatsapp: bad recipient');
  const url = `${graphBase(c.graph_url)}/${encodeURIComponent(c.phone_number_id)}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.access_token || 'none'}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { body: text, preview_url: false },
      ...(replyTo ? { context: { message_id: replyTo } } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`whatsapp send ${res.status}: ${j?.error?.message ?? 'error'}`);
  return String(j?.messages?.[0]?.id ?? '');
}

/** Blue ticks: the customer sees that the message was read (best effort). */
export async function markRead(c: WaCreds, messageId: string): Promise<void> {
  if (!messageId) return;
  let base: string;
  try {
    base = graphBase(c.graph_url);
  } catch {
    return;
  }
  await fetch(`${base}/${encodeURIComponent(c.phone_number_id)}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.access_token || 'none'}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}

/** Conversation key in the dialogs table: one dialog per customer number. */
export const waKey = (from: string) => `wa:${from}`;

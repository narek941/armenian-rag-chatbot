/**
 * Serverless /api/whatsapp: webhook of the WhatsApp Cloud API (Meta, or a local mock of it).
 *   GET  ?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...  -> webhook verification
 *   POST {object: "whatsapp_business_account", entry: [...]}         -> customer messages
 * Each message is routed to the company that owns metadata.phone_number_id (table company_whatsapp),
 * answered by the same bot as the website chat (bible + knowledge base) and sent back through the
 * Cloud API. The dialog appears in the admin inbox; an operator's reply goes back to WhatsApp
 * (see /api/admin action "operator_send").
 * Env: WHATSAPP_SECRET (= platform_secrets 'whatsapp'), WHATSAPP_APP_SECRET (Meta app secret, when the
 * company has none of its own). A webhook without a valid x-hub-signature-256 is ignored, unless
 * WHATSAPP_ALLOW_UNSIGNED=1 (local mock only: never on Vercel).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { query, readBody, send } from './http.js';
import { botRpc, botSecret, rateHit, rpc, supabaseEnv } from '../saas/supabase.js';
import { loadCompany } from '../saas/company.js';
import { botTurn } from '../saas/turn.js';
import { markRead, parseWebhook, sendText, toWhatsAppText, validSignature, waKey, type WaCreds, type WaInbound } from '../saas/whatsapp.js';
import type { Turn } from '../rag/prompt.js';
import { reportError } from '../ops/alert.js';

const sb = supabaseEnv();
const secret = () => process.env.WHATSAPP_SECRET ?? '';

type Route = WaCreds & { company_id: string; slug: string; app_secret: string; verify_token: string; enabled: boolean };

const siteUrl = (req: IncomingMessage) =>
  (process.env.PUBLIC_URL ?? `https://${req.headers['x-forwarded-host'] ?? req.headers.host}`).replace(/\/+$/, '');

// Meta re-delivers a webhook it thinks failed: answer each message id once per instance.
const seen = new Map<string, number>();
function firstTime(id: string): boolean {
  if (!id) return true;
  const now = Date.now();
  if (seen.has(id)) return false;
  seen.set(id, now);
  if (seen.size > 5000) for (const [k, t] of seen) if (now - t > 3600_000) seen.delete(k);
  return true;
}

async function handleMessage(req: IncomingMessage, route: Route, m: WaInbound) {
  const company = await loadCompany(sb!, route.slug);
  if (!company) return;
  const key = waKey(m.from);
  // One customer (or someone forging their number) cannot flood the bot; the company has an hourly cap.
  if (!(await rateHit(sb!, `wa:${company.id}:${m.from}`, 600, Number(process.env.RATE_LIMIT_PER_10MIN ?? 20)))) return;
  if (!(await rateHit(sb!, `co:${company.id}`, 3600, Number(process.env.RATE_LIMIT_COMPANY_PER_HOUR ?? 500)))) return;
  const history = await (botSecret()
    ? botRpc<Turn[]>(sb!, 'bot_history', 'bot_history', { p_company: company.id, p_key: key, p_limit: 6 })
    : rpc<Turn[]>(sb!, 'whatsapp_history', { p_secret: secret(), p_company: company.id, p_key: key, p_limit: 6 })
  ).catch(() => []);
  await markRead(route, m.id);
  const out = await botTurn({
    sb: sb!, company, channel: 'whatsapp', key, message: m.text, history, contact: `+${m.from}`,
    dialogLink: (id) => ({ text: 'Բացել զրույցը', url: `${siteUrl(req)}/admin/${company.slug}#dialogs${id ? `/${id}` : ''}` }),
  });
  await rpc(sb!, 'whatsapp_customer', { p_secret: secret(), p_company: company.id, p_key: key, p_name: m.name, p_phone: `+${m.from}` }).catch((e) =>
    console.error('whatsapp_customer', e.message),
  );
  if (out.answer) await sendText(route, m.from, toWhatsAppText(out.answer), m.id);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (!sb) return send(res, 503, { error: 'Supabase is not configured on the server' });

  if (req.method === 'GET') {
    const q = query(req);
    const token = q.get('hub.verify_token') ?? '';
    const ok = q.get('hub.mode') === 'subscribe' && (await rpc<boolean>(sb, 'whatsapp_verify_token_ok', { p_token: token }).catch(() => false));
    res.statusCode = ok ? 200 : 403;
    res.setHeader('content-type', 'text/plain');
    return res.end(ok ? (q.get('hub.challenge') ?? '') : 'forbidden');
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  if (!secret()) return send(res, 503, { error: 'WHATSAPP_SECRET is not set' });

  let raw = '';
  let body: any;
  try {
    raw = await readBody(req, 1_000_000);
    body = JSON.parse(raw || '{}');
  } catch {
    return send(res, 400, { error: 'bad JSON' });
  }
  // Meta batches a few messages per call; anything bigger is not a real webhook.
  const messages = parseWebhook(body).slice(0, 20);
  const allowUnsigned = /^(1|true|yes)$/i.test(process.env.WHATSAPP_ALLOW_UNSIGNED ?? '');
  const routes = new Map<string, Route | null>();
  for (const m of messages) {
    if (!firstTime(m.id)) continue;
    if (!routes.has(m.phoneNumberId)) {
      routes.set(m.phoneNumberId, await rpc<Route | null>(sb, 'whatsapp_route', { p_secret: secret(), p_phone_number_id: m.phoneNumberId }).catch((e) => {
        void reportError('whatsapp: route', e);
        return null;
      }));
    }
    const route = routes.get(m.phoneNumberId);
    if (!route?.enabled) continue;
    const appSecret = route.app_secret || process.env.WHATSAPP_APP_SECRET || '';
    // Without the signature anyone who knows the number id could make the bot message any phone.
    if (appSecret ? !validSignature(raw, req.headers['x-hub-signature-256'] as string | undefined, appSecret) : !allowUnsigned) {
      console.error(appSecret ? 'whatsapp: bad signature for' : 'whatsapp: no app secret, unsigned webhook ignored for', m.phoneNumberId);
      continue;
    }
    try {
      await handleMessage(req, route, m);
    } catch (e) {
      await reportError('whatsapp: message failed', e, { phoneNumberId: m.phoneNumberId });
    }
  }
  // Always 200: Meta retries (and eventually disables the webhook) on errors.
  return send(res, 200, { ok: true });
}

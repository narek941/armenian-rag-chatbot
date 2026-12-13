/**
 * Replays the demo WhatsApp history (data/demo-zhpit/whatsapp.json) LIVE through a WhatsApp Cloud API
 * mock (ama4devs whatsapp-mock): each customer writes from their own number, the bot answers through
 * the webhook, and the administrator's answers are sent from the admin inbox (operator_send), so they
 * reach the customer's WhatsApp and become operator messages the teacher learns from.
 *
 *   npm run demo:replay -- [--slug zhpit] [--limit 5] [--wait 60000]
 *
 * Needs: the app (npm run dev:web) on APP_URL (default http://localhost:3000) with WHATSAPP_SECRET,
 * the mock on MOCK_URL (default http://localhost:3010) delivering webhooks to APP_URL/api/whatsapp,
 * and in .env SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_EMAIL, SUPABASE_PASSWORD (company owner).
 * Use the demo seed with --no-dialogs first, otherwise the history is there twice.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { rpc, supabaseEnv } from '../src/saas/supabase.js';

const { values } = parseArgs({
  options: {
    slug: { type: 'string', default: 'zhpit' },
    limit: { type: 'string', default: '0' },
    wait: { type: 'string', default: '60000' }, // max wait for the bot's answer (a local model can be slow)
    file: { type: 'string', default: 'data/demo-zhpit/whatsapp.json' },
  },
});
const APP = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const MOCK = (process.env.MOCK_URL ?? 'http://localhost:3010').replace(/\/+$/, '');
const PHONE_ID = process.env.MOCK_PHONE_NUMBER_ID ?? '1234567890';
const sb = supabaseEnv();
if (!sb) throw new Error('set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// HTTP headers are Latin-1: the WhatsApp profile name goes to the mock transliterated.
const AM: Record<string, string> = { ա: 'a', բ: 'b', գ: 'g', դ: 'd', ե: 'e', զ: 'z', է: 'e', ը: 'y', թ: 't', ժ: 'zh', ի: 'i', լ: 'l', խ: 'kh', ծ: 'ts', կ: 'k', հ: 'h', ձ: 'dz', ղ: 'gh', ճ: 'ch', մ: 'm', յ: 'y', ն: 'n', շ: 'sh', ո: 'o', չ: 'ch', պ: 'p', ջ: 'j', ռ: 'r', ս: 's', վ: 'v', տ: 't', ր: 'r', ց: 'ts', ւ: 'v', փ: 'p', ք: 'k', օ: 'o', ֆ: 'f', և: 'ev' };
const latin = (s: string) =>
  s.replace(/ու/g, 'u').replace(/ՈՒ|Ու/g, 'U').replace(/[\u0531-\u0587]/g, (ch) => {
    const low = ch.toLowerCase(), t = AM[low] ?? '';
    return ch === low ? t : t.charAt(0).toUpperCase() + t.slice(1);
  }).replace(/[^\x20-\x7e]/g, '');

type Conv = { name: string; phone: string; turns: ({ c: string } | { o: string })[] };
const data = JSON.parse(readFileSync(values.file!, 'utf8')) as { conversations: Conv[] };
const convs = Number(values.limit) > 0 ? data.conversations.slice(0, Number(values.limit)) : data.conversations;

const auth = await fetch(`${sb.url}/auth/v1/token?grant_type=password`, {
  method: 'POST',
  headers: { apikey: sb.key, 'content-type': 'application/json' },
  body: JSON.stringify({ email: process.env.SUPABASE_EMAIL, password: process.env.SUPABASE_PASSWORD }),
});
if (!auth.ok) throw new Error(`sign-in failed: ${auth.status} ${await auth.text()}`);
const jwt = ((await auth.json()) as { access_token: string }).access_token;
const rest = async <T>(path: string): Promise<T> =>
  (await fetch(`${sb.url}/rest/v1/${path}`, { headers: { apikey: sb.key, authorization: `Bearer ${jwt}` } })).json() as Promise<T>;
const company = (await rest<{ id: string }[]>(`companies?slug=eq.${values.slug}&select=id`))[0];
if (!company) throw new Error(`company /${values.slug} not found or you are not its member`);

async function outbound(contact: string): Promise<number> {
  const r = (await (await fetch(`${MOCK}/settings/conversations`)).json()) as { messages: { direction: string; contact: string }[] };
  return r.messages.filter((m) => m.direction === 'out' && m.contact === contact).length;
}

async function customerSays(c: Conv, text: string) {
  const before = await outbound(c.phone);
  const r = await fetch(`${MOCK}/v23.0/${PHONE_ID}/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer mock', 'content-type': 'application/json', 'x-mock-from': c.phone, 'x-mock-contact-name': latin(c.name) },
    body: JSON.stringify({ messaging_product: 'whatsapp', type: 'text', text: { body: text } }),
  });
  if (!r.ok) throw new Error(`mock: ${r.status} ${await r.text()}`);
  // Wait for the bot's answer; in operator mode the bot stays silent, so stop when the dialog says so.
  const until = Date.now() + Number(values.wait);
  while (Date.now() < until) {
    await sleep(700);
    if ((await outbound(c.phone)) > before) return 'bot';
    const conv = (await rest<{ status: string }[]>(`conversations?company_id=eq.${company.id}&widget_key=eq.wa:${c.phone}&select=status`))[0];
    if (conv?.status === 'operator') return 'operator';
  }
  return 'timeout';
}

async function operatorSays(c: Conv, text: string) {
  const conv = (await rest<{ id: string }[]>(`conversations?company_id=eq.${company.id}&widget_key=eq.wa:${c.phone}&select=id`))[0];
  if (!conv) throw new Error(`no dialog for ${c.phone}`);
  const r = await fetch(`${APP}/api/admin`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'operator_send', companyId: company.id, conversationId: conv.id, text }),
  });
  if (!r.ok) throw new Error(`operator_send: ${r.status} ${await r.text()}`);
  return conv.id;
}

let n = 0;
for (const c of convs) {
  let convId = '';
  for (const t of c.turns) {
    if ('c' in t) {
      const who = await customerSays(c, t.c);
      console.log(`  ${c.name}: ${t.c}  -> ${who}`);
    } else {
      convId = await operatorSays(c, t.o);
      console.log(`  👤 ${t.o.slice(0, 80)}…`);
    }
  }
  // Hand the dialog back to the bot, so the next message from this customer is answered automatically.
  if (convId) await rpc(sb, 'conversation_set_status', { p_conversation: convId, p_status: 'bot' }, jwt);
  console.log(`✓ ${++n}/${convs.length} ${c.name}`);
}
console.log(`done: ${n} WhatsApp dialogs. Open ${APP}/admin/${values.slug}#dialogs and the mock panel ${MOCK}`);

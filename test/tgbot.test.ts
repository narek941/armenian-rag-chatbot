import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { botIdOf, parseUpdate, sameSecret, tgKey, toTelegramHtml } from '../src/saas/tgbot.js';

// ---------- pure helpers ----------
const upd = (message: Record<string, unknown>, update_id = 1) => ({
  update_id,
  message: { message_id: 10, date: 1797186903, chat: { id: 555, type: 'private' }, from: { id: 555, is_bot: false, first_name: 'Անի', last_name: 'Պետրոսյան', username: 'ani_p' }, ...message },
});

describe('Telegram bot updates', () => {
  it('reads a private text message with the customer name and @username', () => {
    expect(parseUpdate(upd({ text: '  plomban inch arzhe? ' }))).toEqual({
      updateId: 1, chatId: 555, messageId: 10, name: 'Անի Պետրոսյան', username: 'ani_p', text: 'plomban inch arzhe?', kind: 'text',
    });
  });
  it('tells /start, media and captions apart', () => {
    expect(parseUpdate(upd({ text: '/start' }))?.kind).toBe('start');
    expect(parseUpdate(upd({ text: '/start promo' }))?.kind).toBe('start');
    expect(parseUpdate(upd({ photo: [{ file_id: 'x' }] }))?.kind).toBe('media');
    expect(parseUpdate(upd({ photo: [{ file_id: 'x' }], caption: 'Սա ի՞նչ է' }))).toMatchObject({ kind: 'text', text: 'Սա ի՞նչ է' });
  });
  it('skips groups, channels, bots and edits', () => {
    expect(parseUpdate(upd({ text: 'x', chat: { id: -100, type: 'group' } }))).toBeNull();
    expect(parseUpdate(upd({ text: 'x', from: { id: 1, is_bot: true } }))).toBeNull();
    expect(parseUpdate({ update_id: 2, edited_message: { text: 'x', chat: { id: 1, type: 'private' } } })).toBeNull();
    expect(parseUpdate({ update_id: 3, channel_post: { text: 'x' } })).toBeNull();
  });
  it('formats the answer as Telegram HTML without the source footer', () => {
    expect(toTelegramHtml('Պլոմբը՝ **22 000 ֏** <b>&\n\nԱղբյուր՝ Գնացուցակ')).toBe('Պլոմբը՝ <b>22 000 ֏</b> &lt;b&gt;&amp;');
    expect(toTelegramHtml('Տես [կայքը](https://ex.am/a?b=1&c=2)')).toBe('Տես <a href="https://ex.am/a?b=1&amp;c=2">կայքը</a>');
    expect(toTelegramHtml('**' + 'x'.repeat(5000) + '**')).toHaveLength(4096);
  });
  it('checks BotFather tokens and webhook secrets', () => {
    expect(botIdOf('7712345678:AAHk3s9dFgH1jKlMn0pQrStUvWxYz012345')).toBe(7712345678);
    expect(botIdOf('7712345678:short')).toBeNull();
    expect(botIdOf('hello')).toBeNull();
    expect(sameSecret('a'.repeat(48), 'a'.repeat(48))).toBe(true);
    expect(sameSecret('b'.repeat(48), 'a'.repeat(48))).toBe(false);
    expect(sameSecret(undefined, 'a'.repeat(48))).toBe(false);
    expect(sameSecret('', '')).toBe(false);
    expect(tgKey(555)).toBe('tg:555');
  });
});

// ---------- webhook and admin actions against fake Supabase + fake Telegram ----------
const SB = 'https://fake.supabase.co';
const TG = 'https://fake.telegram.org';
const TOKEN = '7712345678:AAHk3s9dFgH1jKlMn0pQrStUvWxYz012345';
const HOOK = 'f'.repeat(48);
const COMPANY = { id: '11111111-1111-1111-1111-111111111111', slug: 'zhpit', name: 'Ժպիտ Դենտալ', about: '', greeting: 'Բարև, ես Ժպիտի **օգնականն** եմ։',
  color: '#000', handoffText: 'Կզանգենք։', contactPhone: '+374 10 000000', contactEmail: '', allowedOrigins: '*', prices: [], questions: [] };
const CONV = '22222222-2222-2222-2222-222222222222';

type Call = { url: string; body: any; headers: Record<string, string> };
let calls: Call[] = [];
let status = 'bot';
let route: any;
let tgFail: string | null = null;

const ok = (result: unknown) => new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
function fakeFetch(input: string | URL, init?: RequestInit) {
  const url = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ url, body, headers: (init?.headers ?? {}) as Record<string, string> });
  if (url.startsWith(TG)) {
    const method = url.split('/').pop()!;
    if (tgFail && method === tgFail) return Promise.resolve(new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 }));
    if (method === 'getMe') return Promise.resolve(ok({ ok: true, result: { id: 7712345678, is_bot: true, username: 'zhpit_bot', first_name: 'Ժպիտ' } }));
    if (method === 'sendMessage') return Promise.resolve(ok({ ok: true, result: { message_id: 99 } }));
    return Promise.resolve(ok({ ok: true, result: true }));
  }
  if (url === `${SB}/auth/v1/user`) return Promise.resolve(ok({ id: 'u1', email: 'op@zhpit.am' }));
  const fn = url.replace(`${SB}/rest/v1/rpc/`, '');
  const res: Record<string, unknown> = {
    tgbot_route: route,
    public_company: COMPANY,
    bot_bible: null,
    tgbot_history: [],
    conversation_inbound: status === 'operator' ? { status: 'operator', conversation: CONV, notify: [] } : { status },
    match_candidates: [],
    record_turn: { ok: true, conversation: CONV, handoff: false, notify: [] },
    log_chat: null,
    tgbot_customer: null,
    tgbot_save: { bot_id: 7712345678, username: 'zhpit_bot', enabled: true, dialogs: 0 },
    tgbot_delete: TOKEN,
    operator_reply: 7,
    whatsapp_operator_target: null,
    tgbot_operator_target: { company_id: COMPANY.id, chat_id: 555 },
    tgbot_credentials: { bot_id: 7712345678, username: 'zhpit_bot', token: TOKEN, enabled: true },
  };
  if (!(fn in res)) return Promise.resolve(new Response(JSON.stringify({ message: `no fake for ${fn}` }), { status: 404 }));
  return Promise.resolve(ok(res[fn]));
}

function request(method: string, url: string, body: unknown, headers: Record<string, string> = {}) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage;
  Object.assign(req, { method, url, headers: { host: 'app.test', ...headers } });
  let out = { status: 0, body: '' };
  const res = {
    statusCode: 200,
    setHeader() {},
    end(b: string) { out = { status: (res as any).statusCode, body: b }; },
  } as unknown as ServerResponse;
  return { req, res, result: () => ({ status: out.status, json: out.body ? JSON.parse(out.body) : null }) };
}

let tgbot: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;
let admin: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;
beforeAll(async () => {
  Object.assign(process.env, {
    SUPABASE_URL: SB, SUPABASE_PUBLISHABLE_KEY: 'pk', TELEGRAM_SECRET: 's'.repeat(48), TELEGRAM_API_URL: TG, PUBLIC_URL: 'https://app.test',
    LLM_PROVIDER: 'fake', EMBED_PROVIDER: 'fake', EMBED_DIM: '256',
  });
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  tgbot = (await import('../src/vercel/tgbot.js')).default;
  admin = (await import('../src/vercel/admin.js')).default;
});
beforeEach(() => {
  calls = [];
  status = 'bot';
  tgFail = null;
  route = { company_id: COMPANY.id, slug: 'zhpit', bot_id: 7712345678, username: 'zhpit_bot', token: TOKEN, webhook_secret: HOOK, enabled: true };
});
afterEach(() => vi.clearAllMocks());

let nextUpdate = 100;
async function hook(message: Record<string, unknown>, secret = HOOK) {
  const r = request('POST', '/api/tgbot?bot=7712345678', upd(message, nextUpdate++), { 'x-telegram-bot-api-secret-token': secret });
  await tgbot(r.req, r.res);
  return r.result();
}
const sent = () => calls.filter((c) => c.url === `${TG}/bot${TOKEN}/sendMessage`).map((c) => c.body);
const rpcBody = (fn: string) => calls.find((c) => c.url === `${SB}/rest/v1/rpc/${fn}`)?.body;

describe('/api/tgbot webhook', () => {
  it('answers a customer through the company bot and logs the dialog as Telegram', async () => {
    const r = await hook({ text: 'Ինչքա՞ն արժե պլոմբը' });
    expect(r.status).toBe(200);
    expect(rpcBody('tgbot_route')).toEqual({ p_secret: 's'.repeat(48), p_bot_id: 7712345678 });
    expect(rpcBody('record_turn')).toMatchObject({ p_company: COMPANY.id, p_channel: 'telegram', p_key: 'tg:555', p_question: 'Ինչքա՞ն արժե պլոմբը', p_contact: '@ani_p' });
    expect(rpcBody('tgbot_customer')).toMatchObject({ p_key: 'tg:555', p_name: 'Անի Պետրոսյան', p_username: 'ani_p' });
    expect(calls.some((c) => c.url.endsWith('/sendChatAction'))).toBe(true);
    const [m] = sent();
    expect(m).toMatchObject({ chat_id: 555, parse_mode: 'HTML', reply_parameters: { message_id: 10 } });
    expect(m.text.length).toBeGreaterThan(0);
  });

  it('rejects a wrong secret and an unknown bot', async () => {
    expect((await hook({ text: 'x' }, 'x'.repeat(48))).status).toBe(403);
    route = null;
    expect((await hook({ text: 'x' })).status).toBe(403);
    expect(sent()).toEqual([]);
  });

  it('greets on /start with the company greeting and asks for text on media', async () => {
    await hook({ text: '/start' });
    expect(sent()[0]).toMatchObject({ chat_id: 555, text: 'Բարև, ես Ժպիտի <b>օգնականն</b> եմ։' });
    calls = [];
    await hook({ voice: { file_id: 'v' } });
    expect(sent()[0].text).toMatch(/տեքստ/);
    expect(rpcBody('record_turn')).toBeUndefined();
  });

  it('stays silent while an operator handles the dialog', async () => {
    status = 'operator';
    await hook({ text: 'Կսպասեմ' });
    expect(rpcBody('conversation_inbound')).toMatchObject({ p_key: 'tg:555', p_text: 'Կսպասեմ' });
    expect(sent()).toEqual([]);
  });

  it('does not answer when the bot is paused, and answers a re-delivered update once', async () => {
    route.enabled = false;
    expect((await hook({ text: 'x' })).status).toBe(200);
    expect(sent()).toEqual([]);
    route.enabled = true;
    const r1 = request('POST', '/api/tgbot?bot=7712345678', upd({ text: 'Բարև' }, 7), { 'x-telegram-bot-api-secret-token': HOOK });
    await tgbot(r1.req, r1.res);
    const r2 = request('POST', '/api/tgbot?bot=7712345678', upd({ text: 'Բարև' }, 7), { 'x-telegram-bot-api-secret-token': HOOK });
    await tgbot(r2.req, r2.res);
    expect(sent()).toHaveLength(1);
  });
});

describe('/api/admin Telegram bot actions', () => {
  const call = async (body: Record<string, unknown>) => {
    const r = request('POST', '/api/admin', { companyId: COMPANY.id, ...body }, { authorization: 'Bearer jwt' });
    await admin(r.req, r.res);
    return r.result();
  };

  it('connects a bot: checks the token, stores it, sets the webhook with the same secret', async () => {
    const r = await call({ action: 'tgbot_connect', token: TOKEN });
    expect(r).toMatchObject({ status: 200, json: { ok: true, bot: { username: 'zhpit_bot' } } });
    const save = rpcBody('tgbot_save');
    expect(save).toMatchObject({ p_company: COMPANY.id, p_bot_id: 7712345678, p_username: 'zhpit_bot', p_token: TOKEN });
    const wh = calls.find((c) => c.url.endsWith('/setWebhook'))!.body;
    expect(wh).toMatchObject({ url: 'https://app.test/api/tgbot?bot=7712345678', allowed_updates: ['message'] });
    expect(wh.secret_token).toBe(save.p_webhook_secret);
    expect(calls.findIndex((c) => c.url.endsWith('/tgbot_save'))).toBeLessThan(calls.findIndex((c) => c.url.endsWith('/setWebhook')));
  });

  it('refuses a malformed token without calling Telegram', async () => {
    const r = await call({ action: 'tgbot_connect', token: 'not-a-token' });
    expect(r.status).toBe(400);
    expect(calls.some((c) => c.url.startsWith(TG))).toBe(false);
  });

  it('disconnects: deletes the row and the webhook', async () => {
    expect((await call({ action: 'tgbot_disconnect' })).status).toBe(200);
    expect(calls.some((c) => c.url === `${TG}/bot${TOKEN}/deleteWebhook`)).toBe(true);
  });

  it('sends an operator reply from the inbox to the customer in Telegram', async () => {
    const r = await call({ action: 'operator_send', conversationId: CONV, text: 'Բարև, ես Մարիամն եմ, կօգնեմ։' });
    expect(r).toMatchObject({ status: 200, json: { ok: true, channel: 'telegram', messageId: 99 } });
    expect(sent()[0]).toMatchObject({ chat_id: 555, text: 'Բարև, ես Մարիամն եմ, կօգնեմ։' });
    expect(sent()[0].parse_mode).toBeUndefined();
  });

  it('explains in Armenian when the customer blocked the bot', async () => {
    tgFail = 'sendMessage';
    const r = await call({ action: 'operator_send', conversationId: CONV, text: 'x' });
    expect(r.status).toBe(500);
    expect(r.json.error).toMatch(/արգելափակել/);
  });
});

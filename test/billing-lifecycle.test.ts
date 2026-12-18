import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deactivateBinding, initPayment, makeBindingPayment } from '../src/saas/ameria.js';
import { deliver, eventText, gate, runDaily, type OutboxEvent } from '../src/saas/billing.js';

const bank = { clientId: 'cid', username: 'u', password: 'p', host: 'https://servicestest.ameriabank.am/VPOS', orderOffset: 2_000_000, binding: true };
const sb = { url: 'https://db.example', key: 'pk' };
const SECRET = 'billing-secret-0123456789abcdef';

type Call = { url: string; body: any };
let calls: Call[];
let routes: Record<string, (body: any) => unknown>;

beforeEach(() => {
  calls = [];
  routes = {};
  process.env.BILLING_SECRET = SECRET;
  process.env.TELEGRAM_BOT_TOKEN = 'tg-token';
  delete process.env.RESEND_API_KEY;
  vi.stubGlobal('fetch', async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(routes[key](body)), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.BILLING_SECRET;
  delete process.env.TELEGRAM_BOT_TOKEN;
});

const ev = (kind: string, data: Record<string, unknown> = {}): OutboxEvent => ({
  id: 1, kind, data, company: { id: 'c1', slug: 'acme', name: 'Acme' }, telegram: [111], emails: ['o@example.am'],
});

describe('Ameriabank card binding', () => {
  it('sends CardHolderID with the first payment and charges the saved card later', async () => {
    let sent: any[] = [];
    const fake = (async (url: string, init: any) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ PaymentID: 'p1', ResponseCode: url.includes('InitPayment') ? 1 : '00' }), { status: 200 });
    }) as typeof fetch;
    await initPayment(bank, { orderId: 7, amount: 24900, description: 'x', backUrl: 'https://x', cardHolderId: 'zr7cabc' }, fake);
    expect(sent[0].body.CardHolderID).toBe('zr7cabc');
    await makeBindingPayment(bank, { orderId: 8, amount: 24900, cardHolderId: 'zr7cabc', description: 'renew', backUrl: 'https://x' }, fake);
    expect(sent[1].url).toMatch(/\/api\/VPOS\/MakeBindingPayment$/);
    expect(sent[1].body).toMatchObject({ CardHolderID: 'zr7cabc', OrderID: 2_000_008, Amount: 24900, Currency: '051', PaymentType: 6, ClientID: 'cid' });
    await deactivateBinding(bank, 'zr7cabc', fake);
    expect(sent[2].body).toMatchObject({ CardHolderID: 'zr7cabc', PaymentType: 6 });
  });

  it('first payment without auto-renew sends no CardHolderID', async () => {
    let body: any;
    const fake = (async (_u: string, init: any) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({ PaymentID: 'p1', ResponseCode: 1 }), { status: 200 });
    }) as typeof fetch;
    await initPayment(bank, { orderId: 7, amount: 1, description: 'x', backUrl: 'https://x' }, fake);
    expect(body).not.toHaveProperty('CardHolderID');
  });
});

describe('gate', () => {
  it('asks the database with the secret', async () => {
    routes['/rpc/billing_gate'] = () => ({ ok: false, reason: 'limit', used: 1000, limit: 1000, event: 5 });
    expect(await gate(sb, 'c1')).toMatchObject({ ok: false, reason: 'limit' });
    expect(calls[0].body).toEqual({ p_secret: SECRET, p_company: 'c1' });
  });
  it('fails open when billing is not configured or the database errs', async () => {
    delete process.env.BILLING_SECRET;
    expect(await gate(sb, 'c1')).toEqual({ ok: true, reason: '' });
    expect(calls).toHaveLength(0);
    process.env.BILLING_SECRET = SECRET;
    expect(await gate(sb, 'c1')).toEqual({ ok: true, reason: '' }); // 404 from the fake
  });
});

describe('notifications', () => {
  it('has a text for every event kind', () => {
    for (const k of ['trial_ending', 'trial_ended', 'renew_invoice', 'renew_soon', 'renewed', 'renew_failed', 'past_due', 'suspended', 'limit_80', 'limit_100']) {
      const m = eventText(ev(k, { days: 3, until: '2026-12-25T10:00:00Z', graceUntil: '2026-12-28T10:00:00Z', order: 12, amount: 24900, used: 800, limit: 1000, attempt: 1 }));
      expect(m?.subject, k).toContain('Acme');
      expect(m?.text, k).not.toMatch(/undefined|NaN/);
    }
    expect(eventText(ev('renew_invoice', { order: 12, amount: 24900, until: '2026-12-25T10:00:00Z' }))?.text).toContain('24 900 ֏');
    expect(eventText(ev('trial_ending', { days: 1, until: '2026-12-25T10:00:00Z' }))?.subject).toContain('վաղը');
    expect(eventText(ev('unknown'))).toBeNull();
  });

  it('sends by Telegram and marks the events sent', async () => {
    routes['/rpc/billing_outbox'] = () => [ev('limit_80', { used: 800, limit: 1000 }), { ...ev('suspended'), id: 2, telegram: [], emails: [] }];
    routes['api.telegram.org'] = () => ({ ok: true, result: {} });
    routes['/rpc/billing_event_sent'] = () => null;
    const r = await deliver(sb, 'https://site');
    expect(r).toEqual({ sent: 2, failed: 0 });
    const tg = calls.find((c) => c.url.includes('api.telegram.org'))!;
    expect(tg.body.chat_id).toBe(111);
    expect(tg.body.reply_markup.inline_keyboard[0][0].url).toBe('https://site/billing/acme');
    expect(calls.find((c) => c.url.includes('billing_event_sent'))!.body.p_ids).toEqual([1, 2]);
  });

  it('keeps an event for the next run when every channel failed', async () => {
    routes['/rpc/billing_outbox'] = () => [ev('suspended')];
    routes['api.telegram.org'] = () => ({ ok: false, description: 'blocked' });
    const r = await deliver(sb, 'https://site');
    expect(r).toEqual({ sent: 0, failed: 1 });
    expect(calls.some((c) => c.url.includes('billing_event_sent'))).toBe(false);
  });

  it('emails owners through Resend when configured', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.BILLING_EMAIL_FROM = 'Zruyc AI <billing@example.am>';
    routes['/rpc/billing_outbox'] = () => [{ ...ev('renewed', { order: 3, amount: 9900, until: '2027-01-18T00:00:00Z' }), telegram: [] }];
    routes['api.resend.com'] = () => ({ id: 'e1' });
    routes['/rpc/billing_event_sent'] = () => null;
    expect(await deliver(sb, 'https://site')).toEqual({ sent: 1, failed: 0 });
    const mail = calls.find((c) => c.url.includes('api.resend.com'))!;
    expect(mail.body).toMatchObject({ to: ['o@example.am'], from: 'Zruyc AI <billing@example.am>' });
    expect(mail.body.text).toContain('https://site/billing/acme');
  });
});

describe('daily run', () => {
  const charge = { order: 41, amount: 24900, cardHolderId: 'zr9cabc', plan: 'business', months: 1, company: 'Acme', slug: 'acme' };
  beforeEach(() => {
    routes['/rpc/billing_tick'] = () => ({ charges: [charge], changed: 2 });
    routes['/rpc/billing_mark_paid'] = () => ({ ok: true });
    routes['/rpc/billing_renew_failed'] = () => ({ ok: true });
    routes['/rpc/billing_outbox'] = () => [];
  });

  it('charges the saved card and marks the order paid after checking the answer', async () => {
    const fake = (async () => new Response(JSON.stringify({
      PaymentID: 'pay-9', ResponseCode: '00', Amount: 24900, DepositedAmount: 24900, RefundedAmount: 0, Currency: '051', OrderID: '2000041', CardNumber: '4111****1111',
    }), { status: 200 })) as typeof fetch;
    const r = await runDaily(sb, bank, 'https://site', fake);
    expect(r).toMatchObject({ changed: 2, charges: 1, paid: 1, declined: 0 });
    expect(calls.find((c) => c.url.includes('billing_tick'))!.body).toMatchObject({ p_grace: 7, p_trial_grace: 3, p_invoice_days: 7, p_max_retries: 3 });
    expect(calls.find((c) => c.url.includes('billing_mark_paid'))!.body).toMatchObject({ p_order: 41, p_amount: 24900, p_payment: 'pay-9' });
  });

  it('records a decline, a 3-D Secure request or a wrong amount as a failed renewal', async () => {
    for (const answer of [
      { PaymentID: 'x', ResponseCode: '0116', Amount: 24900, DepositedAmount: 0, RefundedAmount: 0, Currency: '051', OrderID: '2000041' },
      { PaymentID: 'x', ResponseCode: '00', Amount: 24900, DepositedAmount: 24900, RefundedAmount: 0, Currency: '051', OrderID: '2000041', AcsUrl: 'https://acs' },
      { PaymentID: 'x', ResponseCode: '00', Amount: 10, DepositedAmount: 10, RefundedAmount: 0, Currency: '051', OrderID: '2000041' },
    ]) {
      calls = [];
      const fake = (async () => new Response(JSON.stringify(answer), { status: 200 })) as typeof fetch;
      const r = await runDaily(sb, bank, 'https://site', fake);
      expect(r).toMatchObject({ paid: 0, declined: 1 });
      expect(calls.some((c) => c.url.includes('billing_mark_paid'))).toBe(false);
      expect(calls.find((c) => c.url.includes('billing_renew_failed'))!.body.p_order).toBe(41);
    }
  });

  it('does not charge when the bank has not enabled binding', async () => {
    const fake = vi.fn() as unknown as typeof fetch;
    const r = await runDaily(sb, { ...bank, binding: false }, 'https://site', fake);
    expect(fake).not.toHaveBeenCalled();
    expect(r).toMatchObject({ paid: 0, declined: 1 });
  });
});

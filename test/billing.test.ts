import { describe, expect, it } from 'vitest';
import { ameriaEnv, initPayment, ourOrderId, verifyPaid, type PaymentDetails } from '../src/saas/ameria.js';

const env = { clientId: 'cid', username: 'u', password: 'p', host: 'https://servicestest.ameriabank.am/VPOS', orderOffset: 2_000_000, binding: true };
const ok: PaymentDetails = { ResponseCode: '00', Amount: 24900, DepositedAmount: 24900, RefundedAmount: 0, Currency: '051', OrderID: '2000007' };

describe('ameria vPOS', () => {
  it('reads env and picks the test host', () => {
    expect(ameriaEnv({})).toBeNull();
    const e = ameriaEnv({ AMERIA_CLIENT_ID: 'a', AMERIA_USERNAME: 'b', AMERIA_PASSWORD: 'c', AMERIA_TEST: '1', AMERIA_ORDER_OFFSET: '5' });
    expect(e?.host).toContain('servicestest');
    expect(e?.orderOffset).toBe(5);
  });

  it('accepts only a full, approved AMD payment for our order', () => {
    expect(verifyPaid(env, ok, { orderId: 7, amount: 24900 })).toEqual({ paid: true });
    expect(verifyPaid(env, { ...ok, ResponseCode: '0116' }, { orderId: 7, amount: 24900 })).toMatchObject({ reason: 'declined' });
    expect(verifyPaid(env, ok, { orderId: 8, amount: 24900 })).toMatchObject({ reason: 'order_mismatch' });
    expect(verifyPaid(env, { ...ok, Amount: 9900, DepositedAmount: 9900 }, { orderId: 7, amount: 24900 })).toMatchObject({ reason: 'amount_mismatch' });
    expect(verifyPaid(env, { ...ok, DepositedAmount: 0 }, { orderId: 7, amount: 24900 })).toMatchObject({ reason: 'not_completed' });
    expect(verifyPaid(env, { ...ok, RefundedAmount: 100 }, { orderId: 7, amount: 24900 })).toMatchObject({ reason: 'refunded' });
    expect(verifyPaid(env, { ...ok, Currency: '840' }, { orderId: 7, amount: 24900 })).toMatchObject({ reason: 'currency_mismatch' });
    expect(ourOrderId(env, '2000007')).toBe(7);
  });

  it('sends credentials and the offset order id, returns the card page URL', async () => {
    let sent: any;
    const fake = (async (url: string, init: any) => {
      sent = { url, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ PaymentID: 'abc-123', ResponseCode: 1, ResponseMessage: 'OK' }), { status: 200 });
    }) as typeof fetch;
    const r = await initPayment(env, { orderId: 7, amount: 24900, description: 'Business x1', backUrl: 'https://x/api/billing?back=1', lang: 'ru' }, fake);
    expect(sent.url).toBe('https://servicestest.ameriabank.am/VPOS/api/VPOS/InitPayment');
    expect(sent.body).toMatchObject({ ClientID: 'cid', Username: 'u', Password: 'p', OrderID: 2000007, Amount: 24900, Currency: '051', Opaque: '7' });
    expect(r.url).toBe('https://servicestest.ameriabank.am/VPOS/Payments/Pay?id=abc-123&lang=ru');
  });

  it('throws when the bank refuses the payment', async () => {
    const fake = (async () => new Response(JSON.stringify({ PaymentID: '', ResponseCode: 2, ResponseMessage: 'bad' }), { status: 200 })) as typeof fetch;
    await expect(initPayment(env, { orderId: 1, amount: 1, description: 'x', backUrl: 'https://x' }, fake)).rejects.toThrow(/refused/);
  });
});

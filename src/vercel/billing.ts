/**
 * Serverless /api/billing: paying for a plan.
 *   POST {action: "card", companyId, plan, months, lang, autoRenew}   (Authorization: Bearer <Supabase token>)
 *        -> {url}: the Ameriabank card page. Needs AMERIA_* and BILLING_SECRET env. autoRenew saves
 *        the card for monthly charges (only with AMERIA_BINDING=1, after the bank enabled binding).
 *   POST {action: "autorenew", companyId, on}                 -> turn auto-renew off (or back on)
 *   POST {action: "invoice", companyId, plan, months}        -> order + bank details for a transfer
 *   POST {action: "methods"}                                  -> which methods are configured
 *   GET  ?back=1&orderID=..&paymentID=..                      <- the bank sends the payer back here
 *   GET  ?cron=1  (Authorization: Bearer CRON_SECRET)         <- Vercel cron, daily: trial end, grace,
 *        suspension, auto-renew charges, renewal invoices, notifications (src/saas/billing.ts)
 * The order and its amount are created in the database by billing_new_order() as the signed-in
 * owner/admin, so the browser never sets a price. A card payment counts only after the bank's
 * GetPaymentDetails confirms the amount; then billing_mark_paid() extends the subscription.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getUser, rpc, supabaseEnv, SupabaseError } from '../saas/supabase.js';
import { ameriaEnv, deactivateBinding, initPayment, ourOrderId, paymentDetails, verifyPaid } from '../saas/ameria.js';
import { deliver, runDaily } from '../saas/billing.js';
import { timingSafeEqual } from 'node:crypto';
import { query, readJson, send } from './http.js';
import { reportError } from '../ops/alert.js';

const sb = supabaseEnv();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN = /^[a-z0-9-]{2,30}$/;

function siteUrl(req: IncomingMessage): string {
  return (process.env.PUBLIC_URL ?? `https://${req.headers['x-forwarded-host'] ?? req.headers.host}`).replace(/\/+$/, '');
}
function secret(): string {
  return process.env.BILLING_SECRET ?? '';
}
function redirect(res: ServerResponse, to: string) {
  res.statusCode = 302;
  res.setHeader('location', to);
  res.setHeader('cache-control', 'no-store');
  res.end();
}

type Order = { id: number; amount: number; plan: string; months: number; method: string; company: string; slug: string; cardHolderId?: string };

function cronAllowed(req: IncomingMessage): boolean {
  const want = process.env.CRON_SECRET ?? '';
  const got = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (want.length < 16 || got.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (!sb) return send(res, 503, { error: 'Supabase is not configured on the server' });
  const bank = ameriaEnv();

  // ----- the payer returns from the bank -----
  if (req.method === 'GET' && query(req).has('cron')) {
    if (!cronAllowed(req)) return send(res, 401, { error: 'cron only' });
    try {
      const r = await runDaily(sb, bank, siteUrl(req));
      console.log(JSON.stringify({ billing: 'daily', ...r }));
      return send(res, 200, { ok: true, ...r });
    } catch (e) {
      console.error('billing daily', e);
      return send(res, 500, { error: (e as Error).message.slice(0, 300) });
    }
  }

  if (req.method === 'GET') {
    const q = query(req);
    if (!q.has('back')) return send(res, 400, { error: 'unknown request' });
    let slug = '';
    try {
      if (!bank || !secret()) throw new Error('card payments are not configured');
      const opaque = Number(q.get('opaque') ?? '');
      const orderId = Number.isInteger(opaque) && opaque > 0 ? opaque : ourOrderId(bank, q.get('orderID') ?? q.get('orderId') ?? '');
      if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('no order');
      const order = await rpc<{ id: number; amount: number; status: string; slug: string; paymentId: string } | null>(
        sb, 'billing_get_order', { p_secret: secret(), p_order: orderId });
      if (!order) throw new Error('order not found');
      slug = order.slug;
      if (order.status === 'paid') return redirect(res, `/billing/${slug}?paid=1`);
      const paymentId = String(q.get('paymentID') ?? q.get('paymentId') ?? order.paymentId ?? '');
      if (!paymentId) throw new Error('no payment id');
      // The return URL is not signed: only the payment the bank created for this order counts.
      if (order.paymentId && paymentId !== order.paymentId) throw new Error('payment id does not match the order');
      const d = await paymentDetails(bank, paymentId);
      const v = verifyPaid(bank, d, { orderId: order.id, amount: order.amount });
      if (!v.paid) {
        console.log(JSON.stringify({ billing: 'not_paid', order: order.id, reason: v.reason, code: d.ResponseCode }));
        if (v.reason === 'declined') await rpc(sb, 'billing_mark_failed', { p_secret: secret(), p_order: order.id }).catch(() => {});
        return redirect(res, `/billing/${slug}?failed=${encodeURIComponent(v.reason)}`);
      }
      await rpc(sb, 'billing_mark_paid', {
        p_secret: secret(), p_order: order.id, p_payment: paymentId, p_amount: order.amount, p_card: d.CardNumber ?? '',
      });
      console.log(JSON.stringify({ billing: 'paid', order: order.id, amount: order.amount }));
      await deliver(sb, siteUrl(req)).catch(() => {});
      return redirect(res, `/billing/${slug}?paid=1`);
    } catch (e) {
      await reportError('billing: bank return', e, { slug });
      return redirect(res, slug ? `/billing/${slug}?failed=error` : '/admin');
    }
  }

  if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST' });
  let body: any;
  try {
    body = await readJson(req);
  } catch {
    return send(res, 400, { error: 'bad JSON' });
  }
  if (body.action === 'methods') {
    return send(res, 200, { card: !!(bank && secret()), autoRenew: !!(bank?.binding && secret()), invoice: true, invoiceDetails: process.env.INVOICE_DETAILS ?? '' });
  }

  const jwt = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const user = await getUser(sb, jwt);
  if (!user) return send(res, 401, { error: 'sign in again' });
  const companyId = String(body.companyId ?? '');
  if (body.action === 'autorenew') {
    if (!UUID.test(companyId)) return send(res, 400, { error: 'companyId required' });
    try {
      const r = await rpc<{ autoRenew: boolean; dropped: string }>(sb, 'billing_set_auto_renew', { p_company: companyId, p_on: !!body.on }, jwt);
      if (r.dropped && bank) await deactivateBinding(bank, r.dropped).catch((e) => console.error('DeactivateBinding failed', (e as Error).message));
      return send(res, 200, { ok: true, autoRenew: r.autoRenew });
    } catch (e) {
      const status = e instanceof SupabaseError && (e.status === 401 || e.status === 403) ? 403 : 400;
      return send(res, status, { error: (e as Error).message.slice(0, 300) });
    }
  }
  const plan = String(body.plan ?? '');
  const months = Math.trunc(Number(body.months ?? 1));
  if (!UUID.test(companyId) || !PLAN.test(plan) || !(months >= 1 && months <= 12)) return send(res, 400, { error: 'companyId, plan, months required' });

  try {
    if (body.action === 'invoice') {
      const order = await rpc<Order>(sb, 'billing_new_order', { p_company: companyId, p_plan: plan, p_months: months, p_method: 'invoice' }, jwt);
      return send(res, 200, { ok: true, order, invoiceDetails: process.env.INVOICE_DETAILS ?? '' });
    }
    if (body.action === 'card') {
      if (!bank || !secret()) return send(res, 503, { error: 'card payments are not configured yet' });
      const autoRenew = !!body.autoRenew && bank.binding;
      const order = autoRenew
        ? await rpc<Order>(sb, 'billing_new_card_order', { p_company: companyId, p_plan: plan, p_months: months, p_auto_renew: true }, jwt)
        : await rpc<Order>(sb, 'billing_new_order', { p_company: companyId, p_plan: plan, p_months: months, p_method: 'card' }, jwt);
      const lang = ['hy', 'ru', 'en'].includes(body.lang) ? body.lang : 'hy';
      const r = await initPayment(bank, {
        orderId: order.id,
        amount: order.amount,
        description: `${order.plan} x${order.months} - ${order.company} (#${order.id})`,
        backUrl: `${siteUrl(req)}/api/billing?back=1`,
        lang,
        cardHolderId: autoRenew ? order.cardHolderId : undefined,
      });
      await rpc(sb, 'billing_set_payment', { p_secret: secret(), p_order: order.id, p_payment: r.paymentId });
      return send(res, 200, { ok: true, url: r.url, order: order.id });
    }
    return send(res, 400, { error: 'unknown action' });
  } catch (e) {
    const status = e instanceof SupabaseError && (e.status === 401 || e.status === 403) ? 403 : 500;
    if (status === 500) await reportError('billing', e);
    else console.error(e);
    return send(res, status, { error: (e as Error).message.slice(0, 300) });
  }
}

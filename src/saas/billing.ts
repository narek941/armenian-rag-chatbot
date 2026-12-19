/**
 * Subscription lifecycle on the server side (database part: migration 20261218_009_billing_lifecycle.sql).
 *   gate()      before every AI answer: is the company suspended or over its plan's monthly limit?
 *   runDaily()  the Vercel cron: billing_tick (trial end, grace, suspension, renewal orders),
 *               auto-renew charges through Ameriabank card binding, then notifications
 *   deliver()   sends billing notifications by Telegram (the operators' linked chats) and email
 *               (owners and admins, through Resend when RESEND_API_KEY is set)
 * Every call needs BILLING_SECRET (= platform_secrets 'billing'); without it billing is off and the
 * bots answer as before.
 */
import { rpc, type SupabaseEnv } from './supabase.js';
import { makeBindingPayment, verifyPaid, type AmeriaEnv } from './ameria.js';
import { notifyAll } from './telegram.js';

import type { Lang } from '../rag/language.js';

export const billingSecret = () => process.env.BILLING_SECRET ?? '';

/** Reply to the customer while the bot is over its limit or suspended: neutral, no word about payment. */
export const BUSY: Record<Lang, string> = {
  hy: 'Շնորհակալություն հաղորդագրության համար։ Մեր աշխատակիցը շուտով կպատասխանի ձեզ։',
  'hy-latn': 'Շնորհակալություն հաղորդագրության համար։ Մեր աշխատակիցը շուտով կպատասխանի ձեզ։',
  ru: 'Спасибо за сообщение! Наш сотрудник скоро вам ответит.',
};

export type Gate = { ok: boolean; reason: '' | 'suspended' | 'limit'; used?: number; limit?: number | null; event?: number | null };

let warned = false;
/** Counts the message and says whether the bot may answer with AI. Fails open: billing must never break a bot. */
export async function gate(sb: SupabaseEnv, companyId: string): Promise<Gate> {
  const secret = billingSecret();
  if (!secret) {
    if (!warned) console.warn('BILLING_SECRET is not set: plan limits and suspension are not enforced');
    warned = true;
    return { ok: true, reason: '' };
  }
  try {
    return await rpc<Gate>(sb, 'billing_gate', { p_secret: secret, p_company: companyId });
  } catch (e) {
    console.error('billing_gate failed', (e as Error).message);
    return { ok: true, reason: '' };
  }
}

// ---------- notifications ----------
export type OutboxEvent = {
  id: number;
  kind: string;
  data: Record<string, any>;
  company: { id: string; slug: string; name: string };
  telegram: number[];
  emails: string[];
};

const amd = (n: unknown) => `${Number(n).toLocaleString('ru-RU').replace(/\s/g, ' ')} ֏`;
const day = (d: unknown) => {
  const x = new Date(String(d));
  return Number.isNaN(x.getTime()) ? '' : `${String(x.getUTCDate()).padStart(2, '0')}.${String(x.getUTCMonth() + 1).padStart(2, '0')}.${x.getUTCFullYear()}`;
};

/** Subject and text of a notification (Armenian, like the whole interface). */
export function eventText(e: OutboxEvent): { subject: string; text: string } | null {
  const n = e.company.name;
  const d = e.data ?? {};
  switch (e.kind) {
    case 'trial_ending':
      return {
        subject: `${n}՝ փորձաշրջանն ավարտվում է ${Number(d.days) <= 1 ? 'վաղը' : `${d.days} օրից`}`,
        text: `«${n}»-ի փորձաշրջանն ավարտվում է ${day(d.until)}-ին։ Որպեսզի բոտը շարունակի պատասխանել հաճախորդներին, ընտրեք փաթեթը և վճարեք քարտով կամ հաշիվ-ապրանքագրով։`,
      };
    case 'trial_ended':
      return {
        subject: `${n}՝ փորձաշրջանն ավարտվել է`,
        text: `«${n}»-ի փորձաշրջանն ավարտվել է։ Բոտը կաշխատի մինչև ${day(d.graceUntil)}, որից հետո կդադարեցվի, մինչև վճարումը։ Ձեր տվյալները պահպանվում են։`,
      };
    case 'renew_invoice':
      return {
        subject: `${n}՝ հաշիվ №${d.order} (${amd(d.amount)})`,
        text: `«${n}»-ի փաթեթը գործում է մինչև ${day(d.until)}։ Երկարաձգման համար ստեղծվել է պատվեր №${d.order}՝ ${amd(d.amount)}։ Վճարեք բանկային փոխանցմամբ՝ նշելով պատվերի համարը, կամ քարտով։${process.env.INVOICE_DETAILS ? `\n\n${process.env.INVOICE_DETAILS}` : ''}`,
      };
    case 'renew_soon':
      return {
        subject: `${n}՝ փաթեթն ավարտվում է վաղը`,
        text: `«${n}»-ի փաթեթն ավարտվում է ${day(d.until)}-ին։ Երկարաձգեք այն, որպեսզի բոտը չդադարի աշխատել։`,
      };
    case 'renewed':
      return {
        subject: `${n}՝ փաթեթը երկարաձգվեց`,
        text: `Քարտից գանձվել է ${amd(d.amount)} (պատվեր №${d.order})։ Փաթեթը գործում է մինչև ${day(d.until)}։ Շնորհակալություն։`,
      };
    case 'renew_failed':
      return {
        subject: `${n}՝ ավտոմատ վճարումը չհաջողվեց`,
        text: `Չհաջողվեց գանձել ${amd(d.amount)} պահպանված քարտից (փորձ ${d.attempt})։ Կփորձենք կրկին վաղը։ Կարող եք նաև վճարել հիմա՝ այլ քարտով կամ հաշիվ-ապրանքագրով։`,
      };
    case 'past_due':
      return {
        subject: `${n}՝ փաթեթի ժամկետն անցել է`,
        text: `«${n}»-ի փաթեթի ժամկետն անցել է։ Բոտը կաշխատի մինչև ${day(d.graceUntil)}, որից հետո կդադարեցվի, մինչև վճարումը։`,
      };
    case 'suspended':
      return {
        subject: `${n}՝ բոտը դադարեցված է`,
        text: `«${n}»-ի բոտն այլևս ինքնաշխատ չի պատասխանում. բոլոր հաղորդագրությունները փոխանցվում են օպերատորներին։ Վճարումից անմիջապես հետո բոտը կվերսկսի աշխատանքը։ Տվյալները պահպանված են։`,
      };
    case 'limit_80':
      return {
        subject: `${n}՝ օգտագործվել է ամսական սահմանաչափի 80%-ը`,
        text: `Այս ամիս բոտն արդեն տվել է ${d.used} պատասխան ${d.limit}-ից։ Սահմանաչափից հետո հաղորդագրությունները կփոխանցվեն օպերատորներին։ Կարող եք անցնել ավելի մեծ փաթեթի։`,
      };
    case 'limit_100':
      return {
        subject: `${n}՝ ամսական սահմանաչափը սպառված է`,
        text: `Բոտը տվել է այս ամսվա բոլոր ${d.limit} պատասխանները։ Մինչև ամսվա վերջ նոր հաղորդագրությունները փոխանցվում են օպերատորներին։ Անցեք ավելի մեծ փաթեթի, որպեսզի բոտը շարունակի պատասխանել։`,
      };
    default:
      return null;
  }
}

/** Sends one email through Resend (https://resend.com). Returns false when email is not configured. */
export async function sendEmail(to: string[], subject: string, text: string, fetchImpl = fetch): Promise<boolean> {
  const key = process.env.RESEND_API_KEY ?? '';
  const from = process.env.BILLING_EMAIL_FROM ?? '';
  if (!key || !from || !to.length) return false;
  const res = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to, subject, text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return true;
}

/**
 * Sends unsent billing notifications (all of them, or only `ids`) and marks them sent.
 * An event counts as sent when at least one channel took it, or when it has no recipients.
 */
export async function deliver(sb: SupabaseEnv, siteUrl: string, ids?: number[]): Promise<{ sent: number; failed: number }> {
  const secret = billingSecret();
  if (!secret) return { sent: 0, failed: 0 };
  const events = await rpc<OutboxEvent[]>(sb, 'billing_outbox', { p_secret: secret, p_ids: ids?.length ? ids : null });
  const done: number[] = [];
  let failed = 0;
  for (const e of events ?? []) {
    const m = eventText(e);
    if (!m) {
      done.push(e.id);
      continue;
    }
    const link = `${siteUrl}/billing/${e.company.slug}`;
    let ok = 0;
    let tried = 0;
    if (e.telegram?.length) {
      tried++;
      ok += (await notifyAll(e.telegram, `💳 ${m.subject}\n\n${m.text}`, { text: 'Փաթեթ և վճարում', url: link })) > 0 ? 1 : 0;
    }
    if (e.emails?.length && process.env.RESEND_API_KEY) {
      tried++;
      try {
        if (await sendEmail(e.emails, m.subject, `${m.text}\n\n${link}`)) ok++;
      } catch (err) {
        console.error('billing email failed', (err as Error).message);
      }
    }
    if (ok > 0 || tried === 0) done.push(e.id);
    else failed++;
  }
  if (done.length) await rpc(sb, 'billing_event_sent', { p_secret: secret, p_ids: done });
  return { sent: done.length, failed };
}

/** Delivers one gate event without slowing the customer's answer down on failure. */
export async function deliverSoon(sb: SupabaseEnv, siteUrl: string, eventId: number | null | undefined) {
  if (!eventId) return;
  await deliver(sb, siteUrl, [eventId]).catch((e) => console.error('billing notify failed', (e as Error).message));
}

// ---------- daily run ----------
export type Charge = { order: number; amount: number; cardHolderId: string; plan: string; months: number; company: string; slug: string };

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export async function runDaily(sb: SupabaseEnv, bank: AmeriaEnv | null, siteUrl: string, fetchImpl = fetch) {
  const secret = billingSecret();
  if (!secret) throw new Error('BILLING_SECRET is not set');
  const tick = await rpc<{ charges: Charge[]; changed: number }>(sb, 'billing_tick', {
    p_secret: secret,
    p_trial_grace: num(process.env.BILLING_TRIAL_GRACE_DAYS, 3),
    p_grace: num(process.env.BILLING_GRACE_DAYS, 7),
    p_invoice_days: num(process.env.BILLING_INVOICE_DAYS, 7),
    p_max_retries: num(process.env.BILLING_MAX_RETRIES, 3),
  });
  let paid = 0;
  let declined = 0;
  for (const c of tick.charges ?? []) {
    try {
      if (!bank || !bank.binding) throw new Error('card binding is not enabled (AMERIA_BINDING)');
      const r = await makeBindingPayment(
        bank,
        { orderId: c.order, amount: c.amount, cardHolderId: c.cardHolderId, description: `${c.plan} x${c.months} - ${c.company} (#${c.order})`, backUrl: `${siteUrl}/api/billing?back=1` },
        fetchImpl,
      );
      const v = r.AcsUrl ? ({ paid: false, reason: '3ds_required' } as const) : verifyPaid(bank, r, { orderId: c.order, amount: c.amount });
      if (!v.paid) throw new Error(`${v.reason} ${r.ResponseCode ?? ''} ${r.ResponseMessage ?? ''}`.trim());
      await rpc(sb, 'billing_mark_paid', { p_secret: secret, p_order: c.order, p_payment: String(r.PaymentID ?? ''), p_amount: c.amount, p_card: r.CardNumber ?? '' });
      paid++;
    } catch (e) {
      declined++;
      console.error(JSON.stringify({ billing: 'renew_failed', order: c.order, error: (e as Error).message }));
      await rpc(sb, 'billing_renew_failed', { p_secret: secret, p_order: c.order, p_error: (e as Error).message.slice(0, 200) }).catch(() => {});
    }
  }
  const sent = await deliver(sb, siteUrl);
  return { changed: tick.changed, charges: (tick.charges ?? []).length, paid, declined, ...sent };
}

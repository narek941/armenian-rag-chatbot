/**
 * Minimal Ameriabank vPOS (v3) client: register a card payment and check it afterwards.
 * Credentials come from env and are sent only to the bank:
 *   AMERIA_CLIENT_ID, AMERIA_USERNAME, AMERIA_PASSWORD   (from the bank's internet-acquiring contract)
 *   AMERIA_TEST=1          use the bank's test host (servicestest.ameriabank.am)
 *   AMERIA_ORDER_OFFSET    added to our order number: the bank gives a test OrderID range
 * The redirect back from the bank is not signed, so a payment counts only after
 * GetPaymentDetails confirms it (verifyPaid).
 *
 * Auto-renew uses the bank's card binding ("binding transactions"): the first payment is made on the
 * bank's page with a CardHolderID, later charges go through MakeBindingPayment without the payer.
 * The bank enables binding per merchant on a written application (AMERIA_BINDING=1 once approved).
 */
export type AmeriaEnv = { clientId: string; username: string; password: string; host: string; orderOffset: number; binding: boolean };

export function ameriaEnv(env: NodeJS.ProcessEnv = process.env): AmeriaEnv | null {
  const clientId = env.AMERIA_CLIENT_ID ?? '';
  const username = env.AMERIA_USERNAME ?? '';
  const password = env.AMERIA_PASSWORD ?? '';
  if (!clientId || !username || !password) return null;
  const test = /^(1|true|yes)$/i.test(env.AMERIA_TEST ?? '');
  return {
    clientId,
    username,
    password,
    host: test ? 'https://servicestest.ameriabank.am/VPOS' : 'https://services.ameriabank.am/VPOS',
    orderOffset: Number(env.AMERIA_ORDER_OFFSET ?? 0) || 0,
    binding: /^(1|true|yes)$/i.test(env.AMERIA_BINDING ?? ''),
  };
}

export class AmeriaError extends Error {}

async function call<T>(env: AmeriaEnv, endpoint: string, body: Record<string, unknown>, fetchImpl = fetch): Promise<T> {
  const res = await fetchImpl(`${env.host}/api/VPOS/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ ...body, ClientID: env.clientId, Username: env.username, Password: env.password }),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new AmeriaError(`ameria ${endpoint} -> ${res.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AmeriaError(`ameria ${endpoint}: not JSON`);
  }
}

export type InitResult = { paymentId: string; url: string };

/** Registers the payment and returns the bank's card page URL. Amount in AMD. */
export async function initPayment(
  env: AmeriaEnv,
  p: { orderId: number; amount: number; description: string; backUrl: string; lang?: 'hy' | 'ru' | 'en'; cardHolderId?: string },
  fetchImpl = fetch,
): Promise<InitResult> {
  const r = await call<{ PaymentID: string; ResponseCode: number; ResponseMessage: string }>(
    env,
    'InitPayment',
    {
      OrderID: env.orderOffset + p.orderId,
      Amount: p.amount,
      Currency: '051', // AMD
      Description: p.description.slice(0, 120),
      BackURL: p.backUrl,
      Opaque: String(p.orderId),
      ...(p.cardHolderId ? { CardHolderID: p.cardHolderId } : {}),
    },
    fetchImpl,
  );
  if (r.ResponseCode !== 1 || !r.PaymentID) throw new AmeriaError(`InitPayment refused: ${r.ResponseCode} ${r.ResponseMessage ?? ''}`);
  const url = new URL(`${env.host}/Payments/Pay`);
  url.searchParams.set('id', r.PaymentID);
  url.searchParams.set('lang', p.lang === 'hy' || !p.lang ? 'am' : p.lang);
  return { paymentId: r.PaymentID, url: url.toString() };
}

export type PaymentDetails = {
  ResponseCode: string;
  Amount: number;
  DepositedAmount: number;
  RefundedAmount: number;
  Currency: string;
  OrderID: string;
  CardNumber?: string;
  PaymentState?: string;
};

export async function paymentDetails(env: AmeriaEnv, paymentId: string, fetchImpl = fetch): Promise<PaymentDetails> {
  return call<PaymentDetails>(env, 'GetPaymentDetails', { PaymentID: paymentId }, fetchImpl);
}

/**
 * Pure check of the bank's answer against our order: approved ("00"), AMD, our order number,
 * the full amount deposited and nothing refunded. Returns our order id when paid.
 */
export function verifyPaid(
  env: Pick<AmeriaEnv, 'orderOffset'>,
  d: PaymentDetails,
  expected: { orderId: number; amount: number },
): { paid: true } | { paid: false; reason: string } {
  if (String(d.ResponseCode) !== '00') return { paid: false, reason: 'declined' };
  if (Number(d.OrderID) !== env.orderOffset + expected.orderId) return { paid: false, reason: 'order_mismatch' };
  if (String(d.Currency) !== '051' && String(d.Currency).toUpperCase() !== 'AMD') return { paid: false, reason: 'currency_mismatch' };
  if (Math.abs(Number(d.Amount) - expected.amount) > 0.005) return { paid: false, reason: 'amount_mismatch' };
  if (!(Number(d.DepositedAmount) >= expected.amount - 0.005)) return { paid: false, reason: 'not_completed' };
  if (Number(d.RefundedAmount) > 0) return { paid: false, reason: 'refunded' };
  return { paid: true };
}

/** Our order id from the bank's OrderID (undoes AMERIA_ORDER_OFFSET). */
export function ourOrderId(env: Pick<AmeriaEnv, 'orderOffset'>, bankOrderId: string | number): number {
  return Number(bankOrderId) - env.orderOffset;
}

/** PaymentType of card-binding operations in vPOS v3 ("BindingMainRest"). */
const BINDING_TYPE = 6;

export type BindingPayment = PaymentDetails & { PaymentID?: string; ResponseMessage?: string; AcsUrl?: string | null };

/**
 * Charges a saved card (auto-renew). The bank answers synchronously; check the answer with verifyPaid.
 * If the issuer asks for 3-D Secure (AcsUrl) the charge is not complete: treat it as failed and send
 * the payer a link to pay on the bank's page.
 */
export async function makeBindingPayment(
  env: AmeriaEnv,
  p: { orderId: number; amount: number; cardHolderId: string; description: string; backUrl: string },
  fetchImpl = fetch,
): Promise<BindingPayment> {
  return call<BindingPayment>(
    env,
    'MakeBindingPayment',
    {
      CardHolderID: p.cardHolderId,
      OrderID: env.orderOffset + p.orderId,
      Amount: p.amount,
      Currency: '051',
      Description: p.description.slice(0, 120),
      BackURL: p.backUrl,
      PaymentType: BINDING_TYPE,
      Opaque: String(p.orderId),
    },
    fetchImpl,
  );
}

/** Stops the bank from charging a saved card again (auto-renew turned off). */
export async function deactivateBinding(env: AmeriaEnv, cardHolderId: string, fetchImpl = fetch): Promise<{ ResponseCode: string; ResponseMessage?: string }> {
  return call(env, 'DeactivateBinding', { CardHolderID: cardHolderId, PaymentType: BINDING_TYPE }, fetchImpl);
}

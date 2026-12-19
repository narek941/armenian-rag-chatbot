/**
 * /api/health — for uptime monitors and front-end error reports.
 *   GET  → 200 {"ok":true,...} when the site can serve chats, 503 when a dependency is down.
 *          Point an uptime monitor (UptimeRobot, Better Stack, …) at https://<site>/api/health.
 *          ?deep=0 skips the Supabase check (pure "is the function alive").
 *   POST → {"kind":"client-error", message, stack, source, page} from public/monitor.js:
 *          logged, and forwarded to the alert channel only if ALERT_CLIENT_ERRORS=1.
 * Reports only whether settings are present, never their values.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { clientIp, query, rateLimiter, readJson, send } from './http.js';
import { supabaseEnv } from '../saas/supabase.js';
import { reportError } from '../ops/alert.js';

const started = Date.now();
const allowed = rateLimiter(10, 600_000);

export type Check = { ok: boolean; ms?: number; error?: string };

export async function checkSupabase(timeoutMs = 4000): Promise<Check> {
  const sb = supabaseEnv();
  if (!sb) return { ok: false, error: 'SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY not set' };
  const t = Date.now();
  try {
    // plans is a small public table (the landing's price list): proves the REST API and the database answer.
    const r = await fetch(`${sb.url}/rest/v1/plans?select=id&limit=1`, { headers: { apikey: sb.key }, signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? { ok: true, ms: Date.now() - t } : { ok: false, ms: Date.now() - t, error: `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, ms: Date.now() - t, error: e instanceof Error ? e.name : 'error' };
  }
}

/** Which production settings are present (booleans only). */
export function configStatus(env: NodeJS.ProcessEnv = process.env) {
  const has = (k: string) => Boolean(env[k]);
  return {
    supabase: has('SUPABASE_URL') && (has('SUPABASE_PUBLISHABLE_KEY') || has('SUPABASE_ANON_KEY')),
    llm: env.LLM_PROVIDER === 'fake' || has('LLM_API_KEY') || env.LLM_PROVIDER === 'ollama',
    publicUrl: has('PUBLIC_URL'),
    telegram: has('TELEGRAM_BOT_TOKEN'),
    billing: has('BILLING_SECRET'),
    whatsapp: has('WHATSAPP_SECRET'),
    alerts: (has('ALERT_TELEGRAM_CHAT_ID') && has('TELEGRAM_BOT_TOKEN')) || has('ALERT_WEBHOOK_URL'),
  };
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'POST') {
    if (!allowed(clientIp(req))) return send(res, 204, null);
    let b: any = {};
    try {
      b = await readJson(req, 4000);
    } catch {
      return send(res, 400, { error: 'bad body' });
    }
    if (b?.kind !== 'client-error' || typeof b.message !== 'string') return send(res, 400, { error: 'bad body' });
    const extra = { page: String(b.page ?? '').slice(0, 200), source: String(b.source ?? '').slice(0, 300), ua: String(req.headers['user-agent'] ?? '').slice(0, 160) };
    if (process.env.ALERT_CLIENT_ERRORS === '1') await reportError('browser', String(b.message).slice(0, 500), extra);
    else console.warn(JSON.stringify({ level: 'warn', where: 'browser', error: String(b.message).slice(0, 500), stack: String(b.stack ?? '').slice(0, 1500), ...extra }));
    return send(res, 204, null);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });

  const deep = query(req).get('deep') !== '0';
  const supabase = deep ? await checkSupabase() : { ok: true };
  const config = configStatus();
  const ok = supabase.ok && config.supabase && config.llm;
  if (!ok && deep) await reportError('health', supabase.error ?? 'configuration incomplete', { supabase: supabase.ok, config: JSON.stringify(config) });
  send(res, ok ? 200 : 503, {
    ok,
    version: (process.env.VERCEL_GIT_COMMIT_SHA ?? 'local').slice(0, 7),
    env: process.env.VERCEL_ENV ?? 'local',
    region: process.env.VERCEL_REGION ?? '',
    uptimeSec: Math.round((Date.now() - started) / 1000),
    time: new Date().toISOString(),
    checks: { supabase, config },
  });
}

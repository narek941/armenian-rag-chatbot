/**
 * Minimal Supabase REST client (PostgREST + Auth) built on fetch, so the serverless functions stay
 * small. Only the public (publishable) key is used: anonymous calls go through SECURITY DEFINER
 * functions, and admin calls carry the signed-in user's JWT, so Row Level Security applies.
 */
export type SupabaseEnv = { url: string; key: string };

export function supabaseEnv(): SupabaseEnv | null {
  const url = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY ?? '';
  return url && key ? { url, key } : null;
}

export class SupabaseError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(env: SupabaseEnv, path: string, init: RequestInit & { jwt?: string } = {}): Promise<T> {
  const { jwt, ...rest } = init;
  const res = await fetch(`${env.url}${path}`, {
    ...rest,
    headers: {
      apikey: env.key,
      // The publishable key is not a JWT: without a user token, send no Authorization header.
      ...(jwt ? { authorization: `Bearer ${jwt}` } : {}),
      'content-type': 'application/json',
      ...(rest.headers ?? {}),
    },
    signal: rest.signal ?? AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      msg = j.message || j.msg || j.error_description || j.error || msg;
    } catch {}
    throw new SupabaseError(res.status, `supabase ${path.split('?')[0]} -> ${res.status}: ${msg}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export function rpc<T>(env: SupabaseEnv, fn: string, args: Record<string, unknown>, jwt?: string): Promise<T> {
  return call<T>(env, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args), jwt });
}

/** Returns the user behind a JWT, or null if the token is missing, expired or forged. */
export async function getUser(env: SupabaseEnv, jwt: string): Promise<{ id: string; email?: string } | null> {
  if (!jwt) return null;
  try {
    return await call<{ id: string; email?: string }>(env, '/auth/v1/user', { jwt });
  } catch {
    return null;
  }
}

/**
 * Server secret for the bot's database functions (platform_secrets 'server', migration 007).
 * With it the server calls the protected bot_* functions; without it (database not migrated yet)
 * the old open functions, which migration 008 closes.
 */
export const botSecret = () => process.env.BOT_SECRET ?? '';

export function botRpc<T>(
  env: SupabaseEnv,
  secure: string,
  legacy: string,
  args: Record<string, unknown>,
  secureOnly: Record<string, unknown> = {},
): Promise<T> {
  const secret = botSecret();
  return secret ? rpc<T>(env, secure, { p_secret: secret, ...args, ...secureOnly }) : rpc<T>(env, legacy, args);
}

/**
 * Rate limit shared by all serverless instances (rate_limits table). True = allowed.
 * Fails open (database error, no BOT_SECRET): the per-instance limiter in http.ts still applies.
 */
export async function rateHit(env: SupabaseEnv, bucket: string, windowSeconds: number, limit: number): Promise<boolean> {
  const secret = botSecret();
  if (!secret || !(limit > 0)) return true;
  try {
    return await rpc<boolean>(env, 'bot_rate_hit', { p_secret: secret, p_bucket: bucket, p_window_seconds: windowSeconds, p_limit: limit });
  } catch (e) {
    console.error('rate limit check failed', (e as Error).message.slice(0, 200));
    return true;
  }
}

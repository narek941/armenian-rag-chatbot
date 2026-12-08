import type { IncomingMessage, ServerResponse } from 'node:http';

export function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(status === 204 ? '' : JSON.stringify(body));
}

export async function readBody(req: IncomingMessage, max = 10_000): Promise<string> {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > max) throw new Error('body too large');
  }
  return data;
}

export async function readJson(req: IncomingMessage, max?: number): Promise<any> {
  return JSON.parse((await readBody(req, max)) || '{}');
}

export function query(req: IncomingMessage): URLSearchParams {
  return new URL(req.url ?? '/', 'http://x').searchParams;
}

export function clientIp(req: IncomingMessage): string {
  return String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || 'unknown';
}

/** Sets CORS headers when the request's origin is allowed ("*" = any site). */
export function cors(req: IncomingMessage, res: ServerResponse, allowed: string, methods = 'GET, POST, OPTIONS') {
  const origin = String(req.headers.origin ?? '');
  const list = allowed.split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length === 0 || list.includes('*')) res.setHeader('access-control-allow-origin', '*');
  else if (list.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
  }
  res.setHeader('access-control-allow-methods', methods);
  res.setHeader('access-control-allow-headers', 'content-type, authorization');
}

/** Tiny per-instance rate limit so one visitor cannot burn the LLM key. */
export function rateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) return false;
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5000) hits.clear();
    return true;
  };
}

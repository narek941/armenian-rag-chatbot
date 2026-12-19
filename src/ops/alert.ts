/**
 * Error reporting for production: every error goes to the function log as one JSON line (visible in
 * Vercel → Logs, searchable by "level":"error"), and, when configured, to an alert channel:
 *   ALERT_TELEGRAM_CHAT_ID  — a Telegram chat/group id; sent by the platform bot (TELEGRAM_BOT_TOKEN)
 *   ALERT_WEBHOOK_URL       — any incoming webhook (Slack, Discord, Mattermost, Better Stack…):
 *                             receives {"text": "...", "content": "..."} as JSON
 * The same message is sent at most once per ALERT_DEDUP_MIN minutes (default 10) per server instance,
 * so a burst of identical failures does not flood the channel. Never throws.
 */
type Extra = Record<string, unknown>;

const recent = new Map<string, number>();

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Drops values that must never leave the server (keys, tokens, passwords) from the extra fields. */
function safe(extra: Extra = {}): Extra {
  const out: Extra = {};
  for (const [k, v] of Object.entries(extra)) {
    if (/key|token|secret|password|authorization/i.test(k)) continue;
    out[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return out;
}

export function formatAlert(where: string, err: unknown, extra: Extra = {}): string {
  const env = process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'local';
  const sha = (process.env.VERCEL_GIT_COMMIT_SHA ?? '').slice(0, 7);
  const lines = [`🔴 ${where} [${env}${sha ? ' ' + sha : ''}]`, errorText(err).slice(0, 600)];
  const rest = safe(extra);
  if (Object.keys(rest).length) lines.push(JSON.stringify(rest).slice(0, 600));
  return lines.join('\n');
}

/** True when this message should go to the alert channel now (not sent in the last ALERT_DEDUP_MIN). */
export function shouldSend(key: string, now = Date.now()): boolean {
  const windowMs = Number(process.env.ALERT_DEDUP_MIN ?? 10) * 60_000;
  const last = recent.get(key);
  if (last != null && now - last < windowMs) return false;
  recent.set(key, now);
  if (recent.size > 500) recent.clear();
  return true;
}

export async function reportError(where: string, err: unknown, extra: Extra = {}): Promise<void> {
  try {
    console.error(
      JSON.stringify({ level: 'error', where, error: errorText(err), stack: err instanceof Error ? err.stack?.split('\n').slice(0, 6).join('\n') : undefined, ...safe(extra) }),
    );
    const tgChat = process.env.ALERT_TELEGRAM_CHAT_ID ?? '';
    const tgToken = process.env.TELEGRAM_BOT_TOKEN ?? '';
    const hook = process.env.ALERT_WEBHOOK_URL ?? '';
    if (!(tgChat && tgToken) && !hook) return;
    if (!shouldSend(`${where}|${errorText(err).slice(0, 120)}`)) return;
    const text = formatAlert(where, err, extra);
    const jobs: Promise<unknown>[] = [];
    if (tgChat && tgToken) {
      jobs.push(
        fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: tgChat, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(4000),
        }),
      );
    }
    if (hook) {
      jobs.push(
        fetch(hook, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, content: text }),
          signal: AbortSignal.timeout(4000),
        }),
      );
    }
    await Promise.allSettled(jobs);
  } catch {
    // reporting must never break the request
  }
}

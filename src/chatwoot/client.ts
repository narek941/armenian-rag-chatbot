import { config } from '../config.js';

/** Where to reach Chatwoot: from .env for the single-company server, from the database per company. */
export type ChatwootCfg = { url: string; token: string };
const envCfg = (): ChatwootCfg => ({ url: config.CHATWOOT_URL, token: config.CHATWOOT_BOT_TOKEN });

async function cw(cfg: ChatwootCfg, path: string, body: unknown) {
  const res = await fetch(`${cfg.url.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', api_access_token: cfg.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Chatwoot ${path} -> ${res.status}: ${await res.text()}`);
  return res.json();
}

/** Public reply in the conversation (the customer sees it). */
export function sendReply(accountId: number, conversationId: number, content: string, cfg = envCfg()) {
  return cw(cfg, `/api/v1/accounts/${accountId}/conversations/${conversationId}/messages`, {
    content,
    message_type: 'outgoing',
    private: false,
  });
}

/** Internal note for the human agent (the customer does not see it). */
export function sendPrivateNote(accountId: number, conversationId: number, content: string, cfg = envCfg()) {
  return cw(cfg, `/api/v1/accounts/${accountId}/conversations/${conversationId}/messages`, {
    content,
    message_type: 'outgoing',
    private: true,
  });
}

/**
 * Hand off to a human: a conversation with an Agent Bot starts as "pending";
 * switching it to "open" puts it in the agents' inbox and the bot stops answering.
 */
export function handOff(accountId: number, conversationId: number, cfg = envCfg()) {
  return cw(cfg, `/api/v1/accounts/${accountId}/conversations/${conversationId}/toggle_status`, { status: 'open' });
}

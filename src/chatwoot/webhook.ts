import { z } from 'zod';
import { answerQuestion, logAnswer, type Deps } from '../rag/answer.js';
import { handOff, sendPrivateNote, sendReply } from './client.js';
import { recordOperatorReply } from '../learning/candidates.js';

// Only the fields we use from Chatwoot's Agent Bot "message_created" event.
export const MessageCreated = z.object({
  event: z.literal('message_created'),
  message_type: z.string(),
  content: z.string().nullable().optional(),
  private: z.boolean().optional(),
  account: z.object({ id: z.number() }),
  conversation: z.object({ id: z.number(), status: z.string().optional() }),
  // "contact" = customer, "user" = human operator, "agent_bot" = this bot.
  sender: z.object({ type: z.string().optional(), name: z.string().optional() }).passthrough().optional(),
});
export type MessageCreated = z.infer<typeof MessageCreated>;

/** Decides whether the bot should answer this event at all. */
export function shouldAnswer(ev: MessageCreated): boolean {
  if (ev.message_type !== 'incoming') return false; // our own or agents' messages
  if (ev.private) return false;
  if (!ev.content?.trim()) return false; // attachments only, etc.
  // Once a human took over (status "open") or it's resolved, the bot stays quiet.
  if (ev.conversation.status && ev.conversation.status !== 'pending') return false;
  return true;
}

export async function handleMessage(deps: Deps, ev: MessageCreated) {
  const q = ev.content!.trim();
  const r = await answerQuestion(deps, q);
  await sendReply(ev.account.id, ev.conversation.id, r.answer);
  if (r.handoff) {
    await sendPrivateNote(
      ev.account.id,
      ev.conversation.id,
      `🤖 Bot handed off (${r.reason}, top score ${r.topScore?.toFixed(2) ?? '-'}). Customer asked: "${q}"`,
    );
    await handOff(ev.account.id, ev.conversation.id);
  }
  if (deps.db) await logAnswer(deps.db, 'chatwoot', String(ev.conversation.id), q, r);
}

/** A human operator's public reply: the learning loop pairs it with the question the bot could not answer. */
export function isOperatorReply(ev: MessageCreated): boolean {
  return ev.message_type === 'outgoing' && !ev.private && ev.sender?.type === 'user' && !!ev.content?.trim();
}

export async function handleOperatorReply(deps: Deps, ev: MessageCreated) {
  if (!deps.db) return;
  await recordOperatorReply(deps.db, String(ev.conversation.id), ev.content!.trim(), ev.sender?.name ?? '');
}

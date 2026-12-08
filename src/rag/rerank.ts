import type { LlmAdapter } from '../llm/types.js';
import { stripThinking } from '../llm/types.js';
import type { Context } from './retrieve.js';

/**
 * LLM reranker: shows the model the candidates and asks which ones help answer the question.
 * Returns them in the model's order, at most k. An empty result means "nothing relevant".
 */
export async function rerank(llm: LlmAdapter, question: string, cands: Context[], k: number): Promise<Context[]> {
  if (cands.length === 0) return [];
  const list = cands.map((c, i) => `[${i + 1}] ${c.text.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n');
  const raw = await llm.chat([
    {
      role: 'user',
      content:
        `A customer wrote: "${question}"\n\nKnowledge-base entries:\n${list}\n\n` +
        `Which entries contain information that helps answer the customer? ` +
        `Reply with their numbers only, most relevant first, comma-separated (for example: 3,1). ` +
        `If none of them helps, reply: none`,
    },
  ]);
  const text = stripThinking(raw);
  if (/^\s*none\b/i.test(text)) return [];
  const seen = new Set<number>();
  for (const m of text.matchAll(/\d+/g)) {
    const n = Number(m[0]);
    if (n >= 1 && n <= cands.length) seen.add(n);
  }
  return [...seen].slice(0, k).map((n) => cands[n - 1]);
}

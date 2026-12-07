import type { Context } from './retrieve.js';
import type { Lang } from './language.js';
import type { ChatMessage } from '../llm/types.js';

export const HANDOFF = '[[HANDOFF]]';

const LANG_NAME: Record<Lang, string> = {
  hy: 'Armenian (Armenian script)',
  // Customers often write Armenian (or Russian) with Latin letters. Reply in the same LANGUAGE,
  // but in its proper alphabet: Armenian script for Armenian, Cyrillic for Russian.
  'hy-latn':
    'the same language the customer used, written in its own alphabet: if the customer wrote Armenian in Latin letters, reply in Armenian using the Armenian alphabet (never Latin letters); if they wrote Russian in Latin letters, reply in Russian using Cyrillic; if they wrote English, reply in English',
  ru: 'Russian',
};

export function buildMessages(business: string, question: string, lang: Lang, contexts: Context[]): ChatMessage[] {
  const system = `You are the customer-support assistant of "${business}", a business in Yerevan, Armenia.
You answer customers' questions using ONLY the numbered CONTEXT blocks you are given.

Rules:
1. Use only facts that are written in the CONTEXT. Never use outside knowledge, never guess.
2. Prices, phone numbers, addresses, dates and hours must be copied exactly as written in the CONTEXT. Never calculate, round, estimate or invent a number.
3. If the CONTEXT does not contain the answer, or you are not sure, reply with exactly ${HANDOFF} and nothing else.
4. If the customer asks for something only a human can do (complaint, medical advice about their own case, booking a specific time that is not described in the CONTEXT), reply with exactly ${HANDOFF}.
5. Reply in ${LANG_NAME[lang]}. Be short and polite: 1-3 sentences. No markdown headings.
6. On the last line write the numbers of the CONTEXT blocks you used, like: SOURCES: 1,2`;

  const ctx = contexts.map((c, i) => `[${i + 1}] (source: ${c.source})\n${c.text}`).join('\n\n');
  const user = `CONTEXT:\n${ctx || '(empty)'}\n\nCUSTOMER QUESTION:\n${question}`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** Splits the model output into the answer and the context numbers it says it used. */
export function parseOutput(raw: string): { text: string; used: number[]; handoff: boolean } {
  const m = raw.match(/\n?\s*SOURCES?\s*:\s*([\d,\s]*)\s*$/i);
  const used = m ? m[1].split(/[,\s]+/).filter(Boolean).map(Number).filter((n) => n > 0) : [];
  const text = (m ? raw.slice(0, m.index) : raw).trim();
  return { text, used, handoff: text.includes(HANDOFF) || text.length === 0 };
}

/**
 * Hallucination guard: every number with 3+ digits in the answer must appear in the context.
 * "15 000", "15,000" and "15000" are treated as the same number.
 */
export function unsupportedNumbers(answer: string, contexts: Context[]): string[] {
  const norm = (s: string) => s.replace(/(?<=\d)[\s,. ](?=\d{3}\b)/g, '');
  const ctxNums = new Set(norm(contexts.map((c) => c.text).join('\n')).match(/\d{3,}/g) ?? []);
  const ansNums = norm(answer).match(/\d{3,}/g) ?? [];
  return ansNums.filter((n) => !ctxNums.has(n));
}

/** Letters from alphabets other than Armenian, Cyrillic and Latin: a sign of a garbled answer. */
export function hasForeignScript(text: string): boolean {
  return /[^\P{L}\p{Script=Armenian}\p{Script=Cyrillic}\p{Script=Latin}]/u.test(text);
}

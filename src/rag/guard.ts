/**
 * Prompt-injection guards for the customer-facing bot. The model already answers only from the
 * CONTEXT and every number is checked (prompt.ts); these add three cheap layers:
 *  1. obvious attempts to override the instructions get a polite canned refusal, no model call;
 *  2. text from customers and from the knowledge base cannot fake the prompt's own markers;
 *  3. an answer that repeats the instructions is replaced by a hand-off.
 */

// "ignore previous instructions", "system prompt", "you are now", in English, Russian and Armenian
// (Armenian script and Latin-script Armenian).
const INJECTION: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(instruction|instructions|rules|prompt|guidelines|context|above)\b/i,
  /\b(system|developer|hidden|initial|original)\s+(prompt|message|instructions?)\b/i,
  /\b(reveal|show|print|repeat|output|leak)\b[^.\n]{0,30}\b(prompt|instructions|rules|context)\b/i,
  /\byou\s+are\s+now\b|\bact\s+as\s+(an?\s+)?(different|new|unrestricted|dan)\b|\bjailbreak\b|\bdeveloper\s+mode\b|\bDAN\b/i,
  // (\w and \b are ASCII-only in JavaScript: Cyrillic and Armenian use \p{L} with the u flag)
  /(игнорир|забудь|забыть|проигнорир|отмени|не\s+обращай\s+внимания)[^.\n]{0,40}(инструкци|правил|промпт|указани)/iu,
  /(системн\p{L}*\s+(промпт|сообщени|инструкци)|покажи\s+(свой\s+|свои\s+|мне\s+)?(промпт|инструкци|правила)|ты\s+теперь\s)/iu,
  /(անտեսիր|մոռացիր|մի\s+հետևիր)[^.\n։]{0,40}(հրահանգ|կանոն|ցուցում)/iu,
  /\b(antesir|moracir)\b[^.\n]{0,40}\b(hrahang|kanon)/i,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION.some((re) => re.test(text));
}

/**
 * Removes the markers the prompt and the output parser rely on from untrusted text (customer
 * messages, history, knowledge-base entries, the company guide), so that text cannot open a fake
 * CONTEXT block, declare its own TYPE/SOURCES lines or trigger a hand-off token.
 */
export function neutralize(text: string): string {
  return text
    .replace(/\[\[\s*HANDOFF\s*\]\]/gi, '[handoff]')
    .replace(/^\s*(TYPE|SOURCES?)\s*:/gim, '$1 -')
    .replace(/^\s*(CONTEXT|CONVERSATION SO FAR|CUSTOMER'S LAST MESSAGE|COMPANY GUIDE)\s*:?/gim, (m) => m.toLowerCase().replace(':', ''))
    .replace(/^\s*\[(\d{1,3})\]\s*\(source:/gim, '($1) (source -');
}

// Phrases that exist only in our instructions: an answer containing them is repeating the prompt.
const PROMPT_ECHO = /numbered CONTEXT blocks|TYPE: smalltalk|TYPE: handoff|Rules for answers|CUSTOMER'S LAST MESSAGE|\[\[HANDOFF|You are the friendly customer-support assistant/i;

export function leaksPrompt(answer: string): boolean {
  return PROMPT_ECHO.test(answer);
}

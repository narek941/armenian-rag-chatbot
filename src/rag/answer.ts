import type pg from 'pg';
import { config } from '../config.js';
import type { EmbeddingAdapter, LlmAdapter } from '../llm/types.js';
import { detectLang, TEXTS, type Lang } from './language.js';
import { buildMessages, hasForeignScript, parseOutput, unsupportedNumbers, type Turn } from './prompt.js';
import { detectSmallTalk, smallTalkReply } from './smalltalk.js';
import type { Context, Retriever } from './retrieve.js';

export type AnswerResult = {
  answer: string;
  handoff: boolean;
  reason: 'answered' | 'smalltalk' | 'clarify' | 'low_score' | 'model_unsure' | 'unsupported_number' | 'garbled' | 'error';
  lang: Lang;
  topScore: number | null;
  sources: { id: string; source: string; verifiedAt: string | null }[];
  contexts: Context[];
  latencyMs: number;
};

export type Deps = {
  retriever: Retriever;
  llm: LlmAdapter;
  embedder: EmbeddingAdapter;
  db?: pg.Pool;
  /** Knowledge-base topics, offered to the customer in greetings. */
  topics?: string[];
};

export async function answerQuestion(deps: Deps, question: string, history: Turn[] = []): Promise<AnswerResult> {
  const t0 = Date.now();
  const lang = detectLang(question);
  const t = TEXTS[lang];
  const done = (r: Omit<AnswerResult, 'lang' | 'latencyMs'>): AnswerResult => ({ ...r, lang, latencyMs: Date.now() - t0 });

  // "barev", "спасибо", "bye": instant friendly reply, no model, no hand-off.
  const st = detectSmallTalk(question);
  if (st) {
    return done({ answer: smallTalkReply(st, lang, config.BUSINESS_NAME), handoff: false, reason: 'smalltalk', topScore: null, sources: [], contexts: [] });
  }

  try {
    // A short follow-up ("and for LLC?") is searched together with the previous customer message.
    const prevUser = [...history].reverse().find((t) => t.role === 'user')?.content ?? '';
    const query = prevUser && question.trim().split(/\s+/).length <= 5 ? `${prevUser}\n${question}` : question;
    const [qv] = await deps.embedder.embed([query]);
    const contexts = (await deps.retriever.search(qv, config.TOP_K)).filter((c) => c.score >= config.MIN_SCORE);
    const topScore = contexts[0]?.score ?? null;

    // Even with nothing in the base we ask the model: the message may be small talk or need a clarifying question.
    const messages = buildMessages(config.BUSINESS_NAME, question, lang, contexts, { history, topics: deps.topics });
    let out = parseOutput(await deps.llm.chat(messages));
    // Models sometimes slip letters of another alphabet into a word: ask once more, then give up.
    if (!out.handoff && hasForeignScript(out.text)) out = parseOutput(await deps.llm.chat(messages));
    if (!out.handoff && hasForeignScript(out.text)) {
      return done({ answer: t.dontKnow, handoff: true, reason: 'garbled', topScore, sources: [], contexts });
    }
    if (out.handoff) {
      const reason = contexts.length === 0 ? 'low_score' : 'model_unsure';
      return done({ answer: t.dontKnow, handoff: true, reason, topScore, sources: [], contexts });
    }
    // Small talk and clarifying questions must not carry facts: any number in them means trouble.
    if (out.type === 'smalltalk' || out.type === 'clarify') {
      if (/\d/.test(out.text)) {
        return done({ answer: t.dontKnow, handoff: true, reason: 'unsupported_number', topScore, sources: [], contexts });
      }
      return done({ answer: out.text, handoff: false, reason: out.type, topScore, sources: [], contexts });
    }
    // A factual answer with no matching context is a guess: hand off.
    if (contexts.length === 0) {
      return done({ answer: t.dontKnow, handoff: true, reason: 'low_score', topScore, sources: [], contexts });
    }
    if (unsupportedNumbers(out.text, contexts).length > 0) {
      return done({ answer: t.dontKnow, handoff: true, reason: 'unsupported_number', topScore, sources: [], contexts });
    }

    const used = out.used.map((n) => contexts[n - 1]).filter(Boolean);
    const cited = used.length ? used : [contexts[0]];
    const sources = [...new Map(cited.map((c) => [c.source, c])).values()].map((c) => ({
      id: c.id,
      source: c.source,
      verifiedAt: c.verifiedAt,
    }));
    const footer = `${t.source}${lang === 'ru' ? ':' : '՝'} ${sources.map((s) => s.source).join('; ')}`;
    return done({ answer: `${out.text}\n\n${footer}`, handoff: false, reason: 'answered', topScore, sources, contexts });
  } catch (err) {
    console.error('answerQuestion failed', err);
    return done({ answer: t.error, handoff: true, reason: 'error', topScore: null, sources: [], contexts: [] });
  }
}

export async function logAnswer(db: pg.Pool, channel: string, conversationId: string | null, q: string, r: AnswerResult) {
  await db.query(
    `INSERT INTO chat_log (channel, conversation_id, question, answer, handed_off, top_score, sources, latency_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [channel, conversationId, q, r.answer, r.handoff, r.topScore, r.sources.map((s) => s.id), r.latencyMs],
  );
}

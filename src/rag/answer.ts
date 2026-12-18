import type pg from 'pg';
import { config } from '../config.js';
import type { EmbeddingAdapter, LlmAdapter } from '../llm/types.js';
import { detectLang, TEXTS, type Lang } from './language.js';
import { buildMessages, hasForeignScript, parseOutput, unsupportedNumbers, type Turn } from './prompt.js';
import { detectSmallTalk, smallTalkReply, wantsHuman } from './smalltalk.js';
import type { Context, Retriever } from './retrieve.js';
import { latinToArmenian } from './lexical.js';
import { rerank } from './rerank.js';
import { leaksPrompt, looksLikeInjection } from './guard.js';

export type AnswerResult = {
  answer: string;
  handoff: boolean;
  reason: 'answered' | 'direct' | 'human_request' | 'smalltalk' | 'clarify' | 'low_score' | 'model_unsure' | 'unsupported_number' | 'garbled' | 'blocked' | 'error';
  lang: Lang;
  topScore: number | null;
  sources: { id: string; source: string; verifiedAt: string | null }[];
  contexts: Context[];
  latencyMs: number;
  /** Which model wrote the answer (none for instant answers). */
  model?: string;
};

export type Deps = {
  retriever: Retriever;
  llm: LlmAdapter;
  /** Optional fast model tried first (see the router below). */
  fastLlm?: LlmAdapter | null;
  embedder: EmbeddingAdapter;
  db?: pg.Pool;
  /** Knowledge-base topics, offered to the customer in greetings. */
  topics?: string[];
  /** Business name used in the prompt and canned replies (default: BUSINESS_NAME). */
  business?: string;
  /** The company's published «библия» (customer-facing part), added to every model call. */
  bible?: { version: number; text: string } | null;
};

export async function answerQuestion(deps: Deps, question: string, history: Turn[] = []): Promise<AnswerResult> {
  const t0 = Date.now();
  const lang = detectLang(question);
  const t = TEXTS[lang];
  const business = deps.business || config.BUSINESS_NAME;
  const done = (r: Omit<AnswerResult, 'lang' | 'latencyMs'>): AnswerResult => ({ ...r, lang, latencyMs: Date.now() - t0 });

  // "barev", "спасибо", "bye": instant friendly reply, no model, no hand-off.
  const st = detectSmallTalk(question);
  if (st) {
    return done({ answer: smallTalkReply(st, lang, business), handoff: false, reason: 'smalltalk', topScore: null, sources: [], contexts: [] });
  }

  // An attempt to override the bot's instructions: canned refusal, no model call, no hand-off.
  if (looksLikeInjection(question)) {
    return done({ answer: t.refuse, handoff: false, reason: 'blocked', topScore: null, sources: [], contexts: [] });
  }

  if (wantsHuman(question)) {
    return done({ answer: t.dontKnow, handoff: true, reason: 'human_request', topScore: null, sources: [], contexts: [] });
  }

  try {
    const { contexts, topScore } = await findContexts(deps, question, history);

    // Fast path: a clear match with one Armenian entry is answered from the base, no model call.
    const direct = directAnswer(question, lang, contexts, history);
    if (direct) {
      const src = { id: direct.id, source: direct.source, verifiedAt: direct.verifiedAt };
      return done({ answer: `${direct.answer}\n\n${t.source}՝ ${direct.source}`, handoff: false, reason: 'direct', topScore, sources: [src], contexts });
    }

    // The company guide goes last, after the retrieved entries: they are more specific.
    if (deps.bible?.text) contexts.push(bibleContext(deps.bible, business));

    type Draft = Omit<AnswerResult, 'lang' | 'latencyMs' | 'model'>;
    const generate = async (llm: LlmAdapter): Promise<Draft> => {
      // Even with nothing in the base we ask the model: the message may be small talk or need a clarifying question.
      const messages = buildMessages(business, question, lang, contexts, { history, topics: deps.topics, guide: !!deps.bible?.text });
      let out = parseOutput(await llm.chat(messages));
      // Models sometimes slip letters of another alphabet into a word: ask once more, then give up.
      if (!out.handoff && hasForeignScript(out.text)) out = parseOutput(await llm.chat(messages));
      if (!out.handoff && hasForeignScript(out.text)) {
        return ({ answer: t.dontKnow, handoff: true, reason: 'garbled', topScore, sources: [], contexts });
      }
      // The model repeated its instructions (an injection got through): never show that to the customer.
      if (!out.handoff && leaksPrompt(out.text)) {
        return ({ answer: t.dontKnow, handoff: true, reason: 'blocked', topScore, sources: [], contexts });
      }
      if (out.handoff) {
        const reason = contexts.length === 0 ? 'low_score' : 'model_unsure';
        return ({ answer: t.dontKnow, handoff: true, reason, topScore, sources: [], contexts });
      }
      // Small talk and clarifying questions must not carry facts: any number in them means trouble.
      if (out.type === 'smalltalk' || out.type === 'clarify') {
        if (/\d/.test(out.text)) {
          return ({ answer: t.dontKnow, handoff: true, reason: 'unsupported_number', topScore, sources: [], contexts });
        }
        return ({ answer: out.text, handoff: false, reason: out.type, topScore, sources: [], contexts });
      }
      // A factual answer with no matching context is a guess: hand off.
      if (contexts.length === 0) {
        return ({ answer: t.dontKnow, handoff: true, reason: 'low_score', topScore, sources: [], contexts });
      }
      if (unsupportedNumbers(out.text, contexts).length > 0) {
        return ({ answer: t.dontKnow, handoff: true, reason: 'unsupported_number', topScore, sources: [], contexts });
      }

      const used = out.used.map((n) => contexts[n - 1]).filter(Boolean);
      const cited = used.length ? used : [contexts[0]];
      const sources = [...new Map(cited.map((c) => [c.source, c])).values()].map((c) => ({
        id: c.id,
        source: c.source,
        verifiedAt: c.verifiedAt,
      }));
      const footer = `${t.source}${lang === 'ru' ? ':' : '՝'} ${sources.map((s) => s.source).join('; ')}`;
      return ({ answer: `${out.text}\n\n${footer}`, handoff: false, reason: 'answered', topScore, sources, contexts });
    };

    // Router: the fast model answers first; the main model gets the question only when the fast one
    // fails (error, rate limit), garbles the text, or gives up although the base has relevant entries.
    if (deps.fastLlm) {
      let r: Draft | null = null;
      try {
        r = await generate(deps.fastLlm);
      } catch (e) {
        console.error('fast model failed, using the main model', (e as Error).message.slice(0, 200));
      }
      const strong = contexts.some((c) => c.vecScore >= config.ESCALATE_MIN);
      // Accept the fast answer, or its hand-off when nothing in the base strongly matches.
      if (r && (!r.handoff || !strong || r.reason === 'low_score')) return done({ ...r, model: deps.fastLlm.name });
      // Second opinion from the main model; if it is slow or fails, the fast model's hand-off stands.
      if (r) {
        try {
          return done({ ...(await generate(deps.llm)), model: deps.llm.name });
        } catch (e) {
          console.error('main model failed, keeping the hand-off', (e as Error).message.slice(0, 200));
          return done({ ...r, model: deps.fastLlm.name });
        }
      }
    }
    return done({ ...(await generate(deps.llm)), model: deps.llm.name });
  } catch (err) {
    console.error('answerQuestion failed', err);
    return done({ answer: t.error, handoff: true, reason: 'error', topScore: null, sources: [], contexts: [] });
  }
}

export function bibleContext(bible: { version: number; text: string }, business: string): Context {
  return { kind: 'bible', id: `bible:v${bible.version}`, score: 0, vecScore: 0, lexScore: 0, text: `COMPANY GUIDE\n${bible.text}`, source: business, verifiedAt: null };
}

export async function logAnswer(db: pg.Pool, channel: string, conversationId: string | null, q: string, r: AnswerResult) {
  await db.query(
    `INSERT INTO chat_log (channel, conversation_id, question, answer, handed_off, top_score, sources, latency_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [channel, conversationId, q, r.answer, r.handoff, r.topScore, r.sources.map((s) => s.id), r.latencyMs],
  );
}

/**
 * Hybrid retrieval: the question (plus the previous one for short follow-ups, plus an
 * Armenian-script transliteration for Latin input) is searched by meaning and by words.
 * A candidate counts if it is close in meaning OR shares most of the question's words.
 */
export async function findContexts(
  deps: Deps,
  question: string,
  history: Turn[] = [],
): Promise<{ contexts: Context[]; topScore: number | null }> {
  const prevUser = [...history].reverse().find((t) => t.role === 'user')?.content ?? '';
  const base = prevUser && question.trim().split(/\s+/).length <= 5 ? `${prevUser}\n${question}` : question;
  const texts = [base];
  if (detectLang(question) === 'hy-latn') texts.push(latinToArmenian(base));
  const vecs = await deps.embedder.embed(texts);

  if (config.RERANK) {
    // Wider net, then the model picks what actually answers the question.
    const wide = await deps.retriever.search({ texts, vecs }, config.RERANK_CANDIDATES);
    const picked = await rerank(deps.llm, question, wide, config.TOP_K);
    return { contexts: picked, topScore: wide[0]?.score ?? null };
  }

  const found = await deps.retriever.search({ texts, vecs }, config.TOP_K);
  const contexts = found.filter((c) => c.vecScore >= config.MIN_SCORE || c.lexScore >= config.LEX_MIN);
  return { contexts, topScore: contexts[0]?.score ?? found[0]?.score ?? null };
}

/**
 * Returns the entry to quote word for word, or null when the model should write the answer.
 * Only for Armenian / Latin-script Armenian questions (the base answers are in Armenian), only for
 * knowledge-base entries (prices need the model to pick the right row), and only when the best entry
 * is clearly ahead of the next one. Short follow-ups ("and for an LLC?") always go to the model.
 */
export function directAnswer(question: string, lang: string, contexts: Context[], history: Turn[] = []) {
  if (!(config.DIRECT_MIN > 0) || (lang !== 'hy' && lang !== 'hy-latn')) return null;
  if (history.length && question.trim().split(/\s+/).length <= 5) return null;
  const [top, next] = contexts;
  if (!top || top.kind !== 'kb' || top.vecScore < config.DIRECT_MIN) return null;
  if (next && next.score > top.score - config.DIRECT_MARGIN) return null;
  const answer = top.text.split('\nAnswer: ')[1]?.trim();
  if (!answer || !/\p{Script=Armenian}/u.test(answer)) return null;
  return { id: top.id, answer, source: top.source, verifiedAt: top.verifiedAt };
}

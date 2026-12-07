import type pg from 'pg';
import { config } from '../config.js';
import type { EmbeddingAdapter, LlmAdapter } from '../llm/types.js';
import { detectLang, TEXTS, type Lang } from './language.js';
import { buildMessages, hasForeignScript, parseOutput, unsupportedNumbers } from './prompt.js';
import type { Context, Retriever } from './retrieve.js';

export type AnswerResult = {
  answer: string;
  handoff: boolean;
  reason: 'answered' | 'low_score' | 'model_unsure' | 'unsupported_number' | 'garbled' | 'error';
  lang: Lang;
  topScore: number | null;
  sources: { id: string; source: string; verifiedAt: string | null }[];
  contexts: Context[];
  latencyMs: number;
};

export type Deps = { retriever: Retriever; llm: LlmAdapter; embedder: EmbeddingAdapter; db?: pg.Pool };

export async function answerQuestion(deps: Deps, question: string): Promise<AnswerResult> {
  const t0 = Date.now();
  const lang = detectLang(question);
  const t = TEXTS[lang];
  const done = (r: Omit<AnswerResult, 'lang' | 'latencyMs'>): AnswerResult => ({ ...r, lang, latencyMs: Date.now() - t0 });

  try {
    const [qv] = await deps.embedder.embed([question]);
    const contexts = (await deps.retriever.search(qv, config.TOP_K)).filter((c) => c.score >= config.MIN_SCORE);
    const topScore = contexts[0]?.score ?? null;

    // Nothing close enough in the base: do not even ask the model.
    if (contexts.length === 0) {
      return done({ answer: t.dontKnow, handoff: true, reason: 'low_score', topScore, sources: [], contexts });
    }

    const messages = buildMessages(config.BUSINESS_NAME, question, lang, contexts);
    let out = parseOutput(await deps.llm.chat(messages));
    // Models sometimes slip letters of another alphabet into a word: ask once more, then give up.
    if (!out.handoff && hasForeignScript(out.text)) out = parseOutput(await deps.llm.chat(messages));
    if (!out.handoff && hasForeignScript(out.text)) {
      return done({ answer: t.dontKnow, handoff: true, reason: 'garbled', topScore, sources: [], contexts });
    }
    if (out.handoff) {
      return done({ answer: t.dontKnow, handoff: true, reason: 'model_unsure', topScore, sources: [], contexts });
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

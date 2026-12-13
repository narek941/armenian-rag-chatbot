import 'dotenv/config';
import { z } from 'zod';

const Env = z.object({
  PORT: z.coerce.number().default(8787),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/rag'),

  // LLM (chat) adapter
  LLM_PROVIDER: z.enum(['ollama', 'openai', 'fake']).default('ollama'),
  OLLAMA_URL: z.string().default('http://localhost:11434'),
  // Context window for Ollama chat models (tokens). Answers need ~8k, the teacher ~32k.
  OLLAMA_NUM_CTX: z.coerce.number().default(8192),
  TEACHER_NUM_CTX: z.coerce.number().default(32768),
  LLM_MODEL: z.string().default('gemma4:31b'),
  LLM_TEMPERATURE: z.coerce.number().default(0.1),
  LLM_TIMEOUT_MS: z.coerce.number().default(120_000),
  // Optional fast model (same OpenAI-compatible API) tried first; the main model is the fallback.
  LLM_FAST_MODEL: z.string().default(''),
  LLM_FAST_REASONING: z.string().default(''), // sent as reasoning_effort, e.g. "low"; empty = not sent
  LLM_FAST_TIMEOUT_MS: z.coerce.number().default(20_000),
  // When the fast model gives up, ask the main model only if the base has a strong match (cosine).
  // Below it the hand-off stands: most such questions really are not in the base.
  ESCALATE_MIN: z.coerce.number().default(0.75),

  // "Teacher" model: reads the company's data and compiles its «библия» (not in the customer's path,
  // so it may be slow). Empty values fall back to the main LLM settings. To move it to a local
  // server later, change only these: TEACHER_PROVIDER=ollama (+ OLLAMA_URL) or TEACHER_PROVIDER=openai
  // with TEACHER_API_BASE=http://<gpu-server>:8000/v1 (vLLM) / http://<mac>:11434/v1 (Ollama).
  TEACHER_PROVIDER: z.enum(['', 'ollama', 'openai', 'fake']).default(''),
  TEACHER_API_BASE: z.string().default(''),
  TEACHER_API_KEY: z.string().default(''),
  TEACHER_MODEL: z.string().default(''),
  TEACHER_TIMEOUT_MS: z.coerce.number().default(240_000),

  // Embedding adapter
  EMBED_PROVIDER: z.enum(['ollama', 'openai', 'fake']).default('ollama'),
  EMBED_MODEL: z.string().default('bge-m3'),
  EMBED_DIM: z.coerce.number().default(1024),

  // OpenAI-compatible API (provider "openai"): Google AI Studio, DeepInfra, OpenRouter, vLLM ...
  LLM_API_BASE: z.string().default('https://generativelanguage.googleapis.com/v1beta/openai'),
  LLM_API_KEY: z.string().default(''),
  LLM_MERGE_SYSTEM: z
    .string()
    .default('false')
    .transform((s) => s === 'true' || s === '1'),
  EMBED_API_BASE: z.string().default(''), // empty = same as LLM_API_BASE
  EMBED_API_KEY: z.string().default(''), // empty = same as LLM_API_KEY
  EMBED_SEND_DIMENSIONS: z
    .string()
    .default('false')
    .transform((s) => s === 'true' || s === '1'),

  // Retrieval
  TOP_K: z.coerce.number().default(6),
  // Cosine similarity (0..1). Below this the bot does not try to answer and hands off.
  MIN_SCORE: z.coerce.number().default(0.55),
  // Keyword side of the hybrid search: share of the question's trigrams found in a phrasing.
  LEX_MIN: z.coerce.number().default(0.6),
  // Optional second pass: the LLM picks the relevant ones among RERANK_CANDIDATES (adds one model call).
  RERANK: z
    .string()
    .default('false')
    .transform((s) => s === 'true' || s === '1'),
  RERANK_CANDIDATES: z.coerce.number().default(10),
  // Instant answer without the LLM: an Armenian (or Latin-script Armenian) question that matches one
  // knowledge-base entry this closely gets that entry's answer word for word. 0 = always use the LLM.
  DIRECT_MIN: z.coerce.number().default(0.9),
  DIRECT_MARGIN: z.coerce.number().default(0.04),

  // Chatwoot
  CHATWOOT_URL: z.string().default('http://localhost:3000'),
  CHATWOOT_BOT_TOKEN: z.string().default(''),
  // Shared secret put into the Agent Bot outgoing URL as ?secret=...
  WEBHOOK_SECRET: z.string().default(''),

  // Password for the staff pages (questionnaire and review). Empty = staff pages disabled.
  STAFF_TOKEN: z.string().default(''),
  BUSINESS_NAME: z.string().default('Hashvapah Pro'),
});

export const config = Env.parse(process.env);
export type Config = typeof config;

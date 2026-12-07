import 'dotenv/config';
import { z } from 'zod';

const Env = z.object({
  PORT: z.coerce.number().default(8787),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/rag'),

  // LLM (chat) adapter
  LLM_PROVIDER: z.enum(['ollama', 'fake']).default('ollama'),
  OLLAMA_URL: z.string().default('http://localhost:11434'),
  LLM_MODEL: z.string().default('gemma4:31b'),
  LLM_TEMPERATURE: z.coerce.number().default(0.1),
  LLM_TIMEOUT_MS: z.coerce.number().default(120_000),

  // Embedding adapter
  EMBED_PROVIDER: z.enum(['ollama', 'fake']).default('ollama'),
  EMBED_MODEL: z.string().default('bge-m3'),
  EMBED_DIM: z.coerce.number().default(1024),

  // Retrieval
  TOP_K: z.coerce.number().default(4),
  // Cosine similarity (0..1). Below this the bot does not try to answer and hands off.
  MIN_SCORE: z.coerce.number().default(0.55),

  // Chatwoot
  CHATWOOT_URL: z.string().default('http://localhost:3000'),
  CHATWOOT_BOT_TOKEN: z.string().default(''),
  // Shared secret put into the Agent Bot outgoing URL as ?secret=...
  WEBHOOK_SECRET: z.string().default(''),

  BUSINESS_NAME: z.string().default('Smile Dental'),
});

export const config = Env.parse(process.env);
export type Config = typeof config;

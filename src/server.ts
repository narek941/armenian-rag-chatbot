import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.js';
import { pool } from './db.js';
import { createEmbedder, createLlm } from './llm/index.js';
import { answerQuestion, logAnswer, type Deps } from './rag/answer.js';
import { PgRetriever } from './rag/retrieve.js';
import { handleMessage, handleOperatorReply, isOperatorReply, MessageCreated, shouldAnswer } from './chatwoot/webhook.js';
import { registerStaffRoutes } from './learning/routes.js';

export function buildServer(deps: Deps) {
  const app = Fastify({ logger: { level: 'info' } });
  app.register(fastifyStatic, { root: join(import.meta.dirname, '..', 'public') });

  app.get('/health', async () => {
    if (deps.db) await deps.db.query('SELECT 1');
    return { ok: true, llm: deps.llm.name, embedder: deps.embedder.name };
  });

  // Simple chat used by public/index.html and for manual testing.
  const Turn = z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(2000) });
  const ChatBody = z.object({
    message: z.string().min(1).max(2000),
    conversationId: z.string().optional(),
    history: z.array(Turn).max(20).optional(),
  });
  // Same API as the serverless demo, so public/index.html and widget.js work locally too.
  app.get('/api/chat', async () => {
    const prices = deps.db
      ? (await deps.db.query('SELECT item, price_amd AS "priceAmd", price_note AS note FROM prices ORDER BY item')).rows
      : [];
    const questions = deps.db ? (await deps.db.query('SELECT topic, question FROM kb_entries ORDER BY id')).rows : [];
    return { ok: true, llm: deps.llm.name, embedder: deps.embedder.name, business: config.BUSINESS_NAME, prices, questions };
  });

  app.post('/api/chat', (req, reply) => app.inject({ method: 'POST', url: '/chat', payload: req.body as object }).then((r) => reply.code(r.statusCode).type('application/json').send(r.body)));

  app.post('/chat', async (req, reply) => {
    const body = ChatBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'message is required' });
    const r = await answerQuestion(deps, body.data.message, body.data.history ?? []);
    if (deps.db) await logAnswer(deps.db, 'web', body.data.conversationId ?? null, body.data.message, r);
    return {
      answer: r.answer,
      handoff: r.handoff,
      reason: r.reason,
      topScore: r.topScore,
      sources: r.sources,
      latencyMs: r.latencyMs,
    };
  });

  // Chatwoot Agent Bot outgoing URL: http://host.docker.internal:8787/webhooks/chatwoot?secret=...
  app.post('/webhooks/chatwoot', async (req, reply) => {
    const secret = String((req.query as Record<string, unknown>).secret ?? '');
    const a = Buffer.from(secret), b = Buffer.from(config.WEBHOOK_SECRET);
    if (!config.WEBHOOK_SECRET || a.length !== b.length || !timingSafeEqual(a, b)) {
      return reply.code(401).send({ error: 'bad secret' });
    }
    const ev = MessageCreated.safeParse(req.body);
    if (ev.success && isOperatorReply(ev.data)) {
      handleOperatorReply(deps, ev.data).catch((err) => req.log.error({ err }, 'operator reply logging failed'));
      return reply.code(200).send({ learned: true });
    }
    if (!ev.success || !shouldAnswer(ev.data)) return reply.code(200).send({ ignored: true });

    // Answer in the background: Chatwoot does not wait for the LLM.
    handleMessage(deps, ev.data).catch((err) => req.log.error({ err }, 'chatwoot handler failed'));
    return reply.code(200).send({ accepted: true });
  });

  if (deps.db) registerStaffRoutes(app, deps.db);
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const topics = (await pool.query('SELECT DISTINCT topic FROM kb_entries')).rows.map((r) => r.topic as string);
  const app = buildServer({ db: pool, retriever: new PgRetriever(pool), llm: createLlm(), embedder: createEmbedder(), topics });
  await app.listen({ port: config.PORT, host: config.HOST });
}

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import type pg from 'pg';
import { z } from 'zod';
import { config } from '../config.js';
import { addCandidate, approveCandidate, listCandidates, rejectCandidate } from './candidates.js';

type QRow = { id: string; topic: string; question: string; question_ru: string };

async function loadQuestions(): Promise<QRow[]> {
  return parse(await readFile('data/questionnaire.csv', 'utf8'), { columns: true, skip_empty_lines: true, bom: true, trim: true });
}

function staffOk(req: FastifyRequest): boolean {
  const got = Buffer.from(String(req.headers['x-staff-token'] ?? ''));
  const want = Buffer.from(config.STAFF_TOKEN);
  return config.STAFF_TOKEN.length > 0 && got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Staff pages (public/staff.html):
 *  - questionnaire: employees answer typical client questions in their own words
 *  - review: operator replies and questionnaire answers -> approve into data/kb.csv + eval case
 */
export function registerStaffRoutes(app: FastifyInstance, db: pg.Pool) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/api/staff/') && !staffOk(req)) {
      return reply.code(401).send({ error: config.STAFF_TOKEN ? 'wrong staff token' : 'set STAFF_TOKEN in .env to enable staff pages' });
    }
  });

  app.get('/api/staff/questions', async () => {
    const answered = (await db.query(`SELECT ref, count(*)::int AS n FROM kb_candidates WHERE origin = 'questionnaire' GROUP BY ref`)).rows;
    const counts = Object.fromEntries(answered.map((r) => [r.ref, r.n]));
    return (await loadQuestions()).map((q) => ({ ...q, answers: counts[q.id] ?? 0 }));
  });

  const Answers = z.object({
    author: z.string().min(1).max(100),
    answers: z.array(z.object({ id: z.string(), answer: z.string().min(1).max(4000) })).min(1).max(100),
  });
  app.post('/api/staff/answers', async (req, reply) => {
    const body = Answers.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'author and at least one answer are required' });
    const qs = new Map((await loadQuestions()).map((q) => [q.id, q]));
    let saved = 0;
    for (const a of body.data.answers) {
      const q = qs.get(a.id);
      if (!q) continue;
      await addCandidate(db, {
        origin: 'questionnaire',
        question: q.question,
        altQuestion: q.question_ru,
        answer: a.answer.trim(),
        author: body.data.author.trim(),
        topic: q.topic,
        ref: q.id,
      });
      saved++;
    }
    return { saved };
  });

  app.get('/api/staff/candidates', async () => listCandidates(db, 'pending'));

  const Approve = z.object({
    kbId: z.string().regex(/^[a-z0-9_]+$/),
    topic: z.string().min(1),
    question: z.string().min(1),
    phrasings: z.string().default(''),
    answer: z.string().min(1),
    source: z.string().min(1),
    mustContain: z.string().optional(),
  });
  app.post('/api/staff/candidates/:id/approve', async (req, reply) => {
    const body = Approve.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    try {
      await approveCandidate(db, Number((req.params as { id: string }).id), body.data);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    return { ok: true, next: 'run: npm run kb:update' };
  });

  app.post('/api/staff/candidates/:id/reject', async (req) => {
    await rejectCandidate(db, Number((req.params as { id: string }).id));
    return { ok: true };
  });
}

import { appendFile, readFile } from 'node:fs/promises';
import type pg from 'pg';
import { stringify } from 'csv-stringify/sync';
import { parse } from 'csv-parse/sync';

export type Candidate = {
  id: number;
  origin: 'operator' | 'questionnaire';
  question: string;
  alt_question: string;
  answer: string;
  author: string;
  topic: string;
  ref: string | null;
  status: string;
  created_at: string;
};

export async function addCandidate(
  db: pg.Pool,
  c: { origin: Candidate['origin']; question: string; altQuestion?: string; answer: string; author?: string; topic?: string; ref?: string },
): Promise<void> {
  await db.query(
    `INSERT INTO kb_candidates (origin, question, alt_question, answer, author, topic, ref)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT DO NOTHING`,
    [c.origin, c.question, c.altQuestion ?? '', c.answer, c.author ?? '', c.topic ?? '', c.ref ?? null],
  );
}

/**
 * Operator replied in a conversation the bot handed off: pair the reply with the customer's
 * question that caused the hand-off. Only the first operator reply per hand-off is kept.
 */
export async function recordOperatorReply(db: pg.Pool, conversationId: string, answer: string, author: string) {
  const q = await db.query(
    `SELECT id, question FROM chat_log
      WHERE channel = 'chatwoot' AND conversation_id = $1 AND handed_off
      ORDER BY created_at DESC LIMIT 1`,
    [conversationId],
  );
  if (!q.rows[0]) return;
  await addCandidate(db, {
    origin: 'operator',
    question: q.rows[0].question,
    answer,
    author,
    ref: `chat_log:${q.rows[0].id}`,
  });
}

export async function listCandidates(db: pg.Pool, status = 'pending'): Promise<Candidate[]> {
  const r = await db.query('SELECT * FROM kb_candidates WHERE status = $1 ORDER BY created_at', [status]);
  return r.rows;
}

export async function rejectCandidate(db: pg.Pool, id: number) {
  await db.query(`UPDATE kb_candidates SET status = 'rejected', reviewed_at = now() WHERE id = $1`, [id]);
}

export type Approval = {
  kbId: string;
  topic: string;
  question: string;
  phrasings: string; // "|" separated
  answer: string;
  source: string;
  mustContain?: string; // for the eval case
};

/**
 * Approves a candidate: appends a row to the knowledge-base CSV (the source of truth) and an eval
 * case, so the next `npm run kb:update` loads it and checks the bot still passes.
 */
export async function approveCandidate(
  db: pg.Pool,
  id: number,
  a: Approval,
  files = { kb: 'data/kb.csv', eval: 'data/eval.csv' },
): Promise<void> {
  if (!/^[a-z0-9_]+$/.test(a.kbId)) throw new Error('kb id: latin lowercase letters, digits and _ only');
  const existing = parse(await readFile(files.kb, 'utf8'), { columns: true, skip_empty_lines: true, bom: true }) as { id: string }[];
  if (existing.some((r) => r.id === a.kbId)) throw new Error(`kb id "${a.kbId}" already exists`);
  const c = (await db.query('SELECT * FROM kb_candidates WHERE id = $1', [id])).rows[0] as Candidate | undefined;
  if (!c) throw new Error('candidate not found');

  const today = new Date().toISOString().slice(0, 10);
  const kbRow = stringify([[a.kbId, a.topic, a.question, a.phrasings, a.answer, a.source, today]]);
  await appendFile(files.kb, ensureNewline(await readFile(files.kb, 'utf8')) + kbRow);
  // The original wording becomes an eval question, so a later change cannot silently break it.
  const evalRow = stringify([[c.question, a.kbId, a.mustContain ?? '', '']]);
  await appendFile(files.eval, ensureNewline(await readFile(files.eval, 'utf8')) + evalRow);

  await db.query(`UPDATE kb_candidates SET status = 'approved', kb_id = $2, reviewed_at = now() WHERE id = $1`, [id, a.kbId]);
}

function ensureNewline(text: string): string {
  return text.length && !text.endsWith('\n') ? '\n' : '';
}

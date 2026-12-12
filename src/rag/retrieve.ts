import type pg from 'pg';
import { toVector } from '../db.js';
import { lexScore, trigrams } from './lexical.js';

export type Context = {
  kind: 'kb' | 'price' | 'bible';
  id: string;
  score: number; // hybrid score used for ordering
  vecScore: number; // best cosine similarity, 0..1
  lexScore: number; // share of the question's trigrams found in the text, 0..1
  text: string; // what the LLM sees
  source: string;
  verifiedAt: string | null;
};

function fmtDate(d: Date | string | null): string | null {
  if (!d) return null;
  return typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
}

export function formatPrice(p: { item: string; price_amd: number | null; price_note: string }): string {
  const price =
    p.price_amd == null
      ? 'price is set after a consultation (no fixed price)'
      : p.price_amd === 0
      ? `free of charge (0 AMD)${p.price_note ? ` (${p.price_note})` : ''}`
      : `${p.price_amd.toLocaleString('en-US').replaceAll(',', ' ')} AMD${p.price_note ? ` (${p.price_note})` : ''}`;
  return `Service: ${p.item}\nPrice: ${price}`;
}

/** A search request: the question in one or more spellings (original, transliterated) and their vectors. */
export type Query = { texts: string[]; vecs: number[][] };

/** Where contexts come from: Postgres/pgvector in production, memory for the serverless demo. */
export interface Retriever {
  search(q: Query, k: number): Promise<Context[]>;
}

/** Hybrid score: meaning (cosine) plus a bonus for shared words (trigrams). */
export const LEX_WEIGHT = 0.25;
export function hybrid(vec: number, lex: number): number {
  return vec + LEX_WEIGHT * lex;
}

export type Candidate = { ctx: Omit<Context, 'score' | 'vecScore' | 'lexScore'>; text: string; vec: number };

/** Groups scored candidates per entry (best phrasing wins) and keeps the top k, at most 3 prices. */
export function rank(cands: Candidate[], q: Query, k: number): Context[] {
  const qTri = q.texts.map(trigrams);
  const best = new Map<string, Context>();
  for (const c of cands) {
    const tTri = trigrams(c.text);
    const lex = Math.max(...qTri.map((qt) => lexScore(qt, tTri)));
    const score = hybrid(c.vec, lex);
    const prev = best.get(c.ctx.id);
    if (!prev || score > prev.score) {
      best.set(c.ctx.id, {
        ...c.ctx,
        score,
        vecScore: Math.max(c.vec, prev?.vecScore ?? 0),
        lexScore: Math.max(lex, prev?.lexScore ?? 0),
      });
    } else {
      prev.vecScore = Math.max(prev.vecScore, c.vec);
      prev.lexScore = Math.max(prev.lexScore, lex);
    }
  }
  const out: Context[] = [];
  let prices = 0;
  for (const c of [...best.values()].sort((a, b) => b.score - a.score)) {
    if (c.kind === 'price' && prices >= Math.min(k, 3)) continue;
    if (c.kind === 'price') prices++;
    out.push(c);
    if (out.length === k) break;
  }
  return out;
}

export class PgRetriever implements Retriever {
  constructor(private db: pg.Pool) {}
  search(q: Query, k: number) {
    return retrieve(this.db, q, k);
  }
}

export async function retrieve(db: pg.Pool, q: Query, k: number): Promise<Context[]> {
  const cands: Candidate[] = [];
  // Vector candidates for every spelling of the question, plus keyword candidates (pg_trgm).
  const params = q.vecs.map(toVector);
  const vecSql = params.map((_, i) => `1 - (p.embedding <=> $${i + 1})`);
  const best = vecSql.length > 1 ? `GREATEST(${vecSql.join(', ')})` : vecSql[0];
  const lexWhere = q.texts.map((_, i) => `$${params.length + i + 1} <% p.text`).join(' OR ');
  const vecUnion = params
    .map((_, i) => `(SELECT p.id FROM kb_phrasings p ORDER BY p.embedding <=> $${i + 1} LIMIT 40)`)
    .join(' UNION ');

  const kb = await db.query(
    `WITH c AS (${vecUnion} UNION (SELECT p.id FROM kb_phrasings p WHERE ${lexWhere} LIMIT 40))
     SELECT e.id, e.question, e.answer, e.source, e.verified_at, p.text, ${best} AS vec
       FROM c JOIN kb_phrasings p ON p.id = c.id JOIN kb_entries e ON e.id = p.entry_id`,
    [...params, ...q.texts],
  );
  for (const r of kb.rows) {
    cands.push({
      text: r.text,
      vec: Number(r.vec),
      ctx: { kind: 'kb', id: r.id, text: `Question: ${r.question}\nAnswer: ${r.answer}`, source: r.source, verifiedAt: fmtDate(r.verified_at) },
    });
  }

  const prices = await db.query(
    `SELECT id, item, aliases, price_amd, price_note, source, verified_at, ${best} AS vec FROM prices p`,
    params,
  );
  for (const r of prices.rows) {
    cands.push({
      text: `${r.item} ${r.aliases}`,
      vec: Number(r.vec),
      ctx: { kind: 'price', id: `price:${r.id}`, text: formatPrice(r), source: r.source, verifiedAt: fmtDate(r.verified_at) },
    });
  }
  return rank(cands, q, k);
}

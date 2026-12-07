import type pg from 'pg';
import { toVector } from '../db.js';

export type Context = {
  kind: 'kb' | 'price';
  id: string;
  score: number; // cosine similarity, 0..1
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

/** Where contexts come from: Postgres/pgvector in production, memory for the serverless demo. */
export interface Retriever {
  search(queryVec: number[], k: number): Promise<Context[]>;
}

export class PgRetriever implements Retriever {
  constructor(private db: pg.Pool) {}
  search(queryVec: number[], k: number) {
    return retrieve(this.db, queryVec, k);
  }
}

export async function retrieve(db: pg.Pool, queryVec: number[], k: number): Promise<Context[]> {
  const vec = toVector(queryVec);

  // Best-matching phrasing per entry. Inner LIMIT keeps the HNSW index useful as the KB grows.
  const kb = await db.query(
    `SELECT e.id, e.question, e.answer, e.source, e.verified_at, max(n.score) AS score
       FROM (SELECT entry_id, 1 - (embedding <=> $1) AS score
               FROM kb_phrasings ORDER BY embedding <=> $1 LIMIT 50) n
       JOIN kb_entries e ON e.id = n.entry_id
      GROUP BY e.id
      ORDER BY score DESC
      LIMIT $2`,
    [vec, k],
  );

  const prices = await db.query(
    `SELECT id, item, price_amd, price_note, source, verified_at, 1 - (embedding <=> $1) AS score
       FROM prices ORDER BY embedding <=> $1 LIMIT $2`,
    [vec, Math.min(k, 3)],
  );

  const out: Context[] = [
    ...kb.rows.map((r) => ({
      kind: 'kb' as const,
      id: r.id,
      score: Number(r.score),
      text: `Question: ${r.question}\nAnswer: ${r.answer}`,
      source: r.source,
      verifiedAt: fmtDate(r.verified_at),
    })),
    ...prices.rows.map((r) => ({
      kind: 'price' as const,
      id: `price:${r.id}`,
      score: Number(r.score),
      text: formatPrice(r),
      source: r.source,
      verifiedAt: fmtDate(r.verified_at),
    })),
  ];
  return out.sort((a, b) => b.score - a.score).slice(0, k);
}

import { parse } from 'csv-parse/sync';
import type { EmbeddingAdapter } from '../llm/types.js';
import { KbRow, PriceRow, splitPhrasings, validateRows } from '../kb/load.js';
import { formatPrice, type Context, type Retriever } from './retrieve.js';

type Item = { vec: number[]; ctx: Omit<Context, 'score'> };

/**
 * In-memory retriever for small knowledge bases (a few hundred rows) and serverless demos:
 * the same CSVs and scoring as Postgres, without a database. Embeds everything once per process.
 */
export class MemoryRetriever implements Retriever {
  private items: Item[] = [];

  static async fromCsv(kbCsv: string, pricesCsv: string, embedder: EmbeddingAdapter): Promise<MemoryRetriever> {
    const opts = { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, bom: true };
    const kb = validateRows(KbRow, parse(kbCsv, opts), 'kb.csv');
    const prices = validateRows(PriceRow, parse(pricesCsv, opts), 'prices.csv');

    const entries: { text: string; ctx: Item['ctx'] }[] = [];
    for (const r of kb) {
      const ctx = {
        kind: 'kb' as const,
        id: r.id,
        text: `Question: ${r.question}\nAnswer: ${r.answer}`,
        source: r.source,
        verifiedAt: r.verified_at,
      };
      for (const text of [r.question, ...splitPhrasings(r.phrasings)]) entries.push({ text, ctx });
    }
    for (const p of prices) {
      entries.push({
        text: [p.item, ...splitPhrasings(p.aliases), 'գին', 'gin', 'цена'].join(' | '),
        ctx: { kind: 'price', id: `price:${p.id}`, text: formatPrice(p), source: p.source, verifiedAt: p.verified_at },
      });
    }
    const vecs = await embedder.embed(entries.map((e) => e.text));
    const m = new MemoryRetriever();
    m.items = entries.map((e, i) => ({ vec: vecs[i], ctx: e.ctx }));
    return m;
  }

  async search(queryVec: number[], k: number): Promise<Context[]> {
    const best = new Map<string, Context>();
    for (const it of this.items) {
      const score = cosine(queryVec, it.vec);
      const prev = best.get(it.ctx.id);
      if (!prev || score > prev.score) best.set(it.ctx.id, { ...it.ctx, score });
    }
    const all = [...best.values()].sort((a, b) => b.score - a.score);
    // Same mix as Postgres: top-k overall, at most 3 price rows.
    const out: Context[] = [];
    let priceCount = 0;
    for (const c of all) {
      if (c.kind === 'price' && priceCount >= Math.min(k, 3)) continue;
      if (c.kind === 'price') priceCount++;
      out.push(c);
      if (out.length === k) break;
    }
    return out;
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

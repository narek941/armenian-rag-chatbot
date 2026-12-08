import { parse } from 'csv-parse/sync';
import type { EmbeddingAdapter } from '../llm/types.js';
import { KbRow, PriceRow, splitPhrasings, validateRows } from '../kb/load.js';
import { formatPrice, rank, type Candidate, type Query, type Retriever } from './retrieve.js';

type Item = { vec: number[]; text: string; ctx: Candidate['ctx'] };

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
      // The answer is searchable too: "parking ka?" finds the entry whose answer mentions parking.
      for (const text of [r.question, ...splitPhrasings(r.phrasings), r.answer]) entries.push({ text, ctx });
    }
    for (const p of prices) {
      entries.push({
        text: [p.item, ...splitPhrasings(p.aliases), 'գին', 'gin', 'цена'].join(' | '),
        ctx: { kind: 'price', id: `price:${p.id}`, text: formatPrice(p), source: p.source, verifiedAt: p.verified_at },
      });
    }
    const vecs = await embedder.embed(entries.map((e) => e.text));
    const m = new MemoryRetriever();
    m.items = entries.map((e, i) => ({ vec: vecs[i], text: e.text, ctx: e.ctx }));
    return m;
  }

  async search(q: Query, k: number) {
    const cands = this.items.map((it) => ({
      ctx: it.ctx,
      text: it.text,
      vec: Math.max(...q.vecs.map((v) => cosine(v, it.vec))),
    }));
    return rank(cands, q, k);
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

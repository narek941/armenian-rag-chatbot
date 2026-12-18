import { rank, formatPrice, type Candidate, type Query, type Retriever } from '../rag/retrieve.js';
import { botView } from '../bible/compile.js';
import { botRpc, rpc, type SupabaseEnv } from './supabase.js';

export type PublicCompany = {
  id: string;
  slug: string;
  name: string;
  about: string;
  greeting: string;
  color: string;
  handoffText: string;
  contactPhone: string;
  contactEmail: string;
  allowedOrigins: string;
  /** Changes when the KB, prices or name change (older databases: undefined). */
  kbVersion?: string;
  prices: { item: string; priceAmd: number | null; note: string }[];
  questions: { topic: string; question: string }[];
};

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

// Company settings change rarely: cache them per serverless instance for a short time.
const cache = new Map<string, { at: number; value: PublicCompany | null }>();
const TTL_MS = 30_000;

export async function loadCompany(env: SupabaseEnv, slug: string): Promise<PublicCompany | null> {
  if (!SLUG_RE.test(slug)) return null;
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await rpc<PublicCompany | null>(env, 'public_company', { p_slug: slug });
  cache.set(slug, { at: Date.now(), value });
  return value;
}

type MatchRow = {
  kind: 'kb' | 'price';
  item_id: string;
  match_text: string;
  vec: number;
  question: string | null;
  answer: string | null;
  item: string | null;
  price_amd: number | null;
  price_note: string | null;
  source: string;
  verified_at: string | null;
};

/** Retrieval for one company: candidates from Supabase (pgvector + pg_trgm), ranking in rank(). */
export class SupabaseRetriever implements Retriever {
  constructor(private env: SupabaseEnv, private companyId: string, private defaultSource = '') {}

  async search(q: Query, k: number) {
    const rows = await botRpc<MatchRow[]>(this.env, 'bot_match', 'match_candidates', {
      p_company: this.companyId,
      p_vecs: q.vecs.map((v) => `[${v.join(',')}]`),
      p_texts: q.texts,
      p_limit: 40,
    });
    return rank(rows.map((r) => toCandidate(r, this.defaultSource)), q, k);
  }
}

export function toCandidate(r: MatchRow, defaultSource = ''): Candidate {
  if (r.kind === 'price') {
    return {
      text: r.match_text,
      vec: Number(r.vec),
      ctx: {
        kind: 'price',
        id: `price:${r.item_id}`,
        text: formatPrice({ item: r.item ?? '', price_amd: r.price_amd, price_note: r.price_note ?? '' }),
        source: r.source || defaultSource || '—',
        verifiedAt: r.verified_at,
      },
    };
  }
  return {
    text: r.match_text,
    vec: Number(r.vec),
    ctx: { kind: 'kb', id: r.item_id, text: `Question: ${r.question}\nAnswer: ${r.answer}`, source: r.source || defaultSource || '—', verifiedAt: r.verified_at },
  };
}

// Published «библия» per company (customer-facing part), cached like the company settings.
const bibleCache = new Map<string, { at: number; value: { version: number; text: string } | null }>();

export async function loadBible(env: SupabaseEnv, companyId: string): Promise<{ version: number; text: string } | null> {
  const hit = bibleCache.get(companyId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value: { version: number; text: string } | null = null;
  try {
    const b = await botRpc<{ version: number; content: string } | null>(env, 'bot_guide', 'bot_bible', { p_company: companyId });
    value = b?.content ? { version: b.version, text: botView(b.content) } : null;
  } catch {
    value = null; // database without migration 005: answer from the knowledge base only
  }
  bibleCache.set(companyId, { at: Date.now(), value });
  return value;
}

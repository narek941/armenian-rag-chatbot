import { readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';

/** Reads a local CSV file or a Google Sheet "Publish to web → CSV" URL. */
export async function readCsv(pathOrUrl: string): Promise<Record<string, string>[]> {
  const text = /^https?:\/\//.test(pathOrUrl)
    ? await (await fetch(pathOrUrl, { signal: AbortSignal.timeout(30_000) })).text()
    : await readFile(pathOrUrl, 'utf8');
  return parse(text, { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, bom: true });
}

const date = z
  .string()
  .optional()
  .transform((s) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null));

export const KbRow = z.object({
  id: z.string().min(1),
  topic: z.string().min(1),
  question: z.string().min(1),
  phrasings: z.string().default(''), // "|" separated: Armenian, Latin-script Armenian, Russian ...
  answer: z.string().min(1),
  source: z.string().min(1),
  verified_at: date,
});
export type KbRow = z.infer<typeof KbRow>;

export const PriceRow = z.object({
  id: z.string().min(1),
  item: z.string().min(1),
  aliases: z.string().default(''),
  price_amd: z
    .string()
    .optional()
    .transform((s) => {
      const n = s?.replace(/[\s,]/g, '');
      return n && /^\d+$/.test(n) ? Number(n) : null;
    }),
  price_note: z.string().default(''),
  source: z.string().min(1),
  verified_at: date,
});
export type PriceRow = z.infer<typeof PriceRow>;

export function splitPhrasings(s: string): string[] {
  return s.split('|').map((x) => x.trim()).filter(Boolean);
}

export function validateRows<T>(schema: z.ZodType<T>, rows: Record<string, string>[], file: string): T[] {
  const out: T[] = [];
  const errors: string[] = [];
  rows.forEach((r, i) => {
    const p = schema.safeParse(r);
    if (p.success) out.push(p.data);
    else errors.push(`${file} row ${i + 2}: ${p.error.issues.map((x) => `${x.path.join('.')} ${x.message}`).join(', ')}`);
  });
  if (errors.length) throw new Error(`Invalid rows:\n${errors.join('\n')}`);
  const ids = out.map((r) => (r as { id: string }).id);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dup.length) throw new Error(`${file}: duplicate ids ${[...new Set(dup)].join(', ')}`);
  return out;
}

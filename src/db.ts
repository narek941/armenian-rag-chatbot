import pg from 'pg';
import pgvector from 'pgvector/pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL });

/** Vectors are sent as text ('[0.1,0.2,...]'), so no custom type registration is needed. */
export function toVector(v: number[]): string {
  return pgvector.toSql(v) as string;
}

import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import pg from "pg";
import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";

// Dates stay text, times become ISO text, counts and sums become numbers.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) => new Date(value).toISOString());
pg.types.setTypeParser(pg.types.builtins.INT8, Number);
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);

// Node gives each address of a host 250 ms to answer. From India the database in the US needs longer,
// so every address was given up and the connection never opened.
setDefaultAutoSelectFamilyAttemptTimeout(3_000);

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  // Opening a connection to Neon takes far longer than a query, so idle ones are kept for a while.
  // A Vercel function is paused between requests, and connections do not survive that.
  idleTimeoutMillis: process.env.VERCEL ? 5_000 : 240_000,
  connectionTimeoutMillis: 15_000,
  keepAlive: true,
  // Queries started together travel together, which saves waiting for the network.
  pipeline: true,
} as pg.PoolConfig);
pool.on("error", (error) => logger.error({ err: error }, "Idle database connection failed"));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export interface Db {
  rows<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(text: string, params?: unknown[]): Promise<T | undefined>;
}

const camelKeys = new Map<string, string>();
function camel(key: string) {
  let name = camelKeys.get(key);
  if (!name) {
    name = key.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
    camelKeys.set(key, name);
  }
  return name;
}
const camelRow = (row: Row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [camel(key), value]));

const wrap = (client: pg.Pool | pg.PoolClient): Db => ({
  async rows<T>(text: string, params?: unknown[]) {
    return (await client.query(text, params)).rows.map(camelRow) as T[];
  },
  async one<T>(text: string, params?: unknown[]) {
    const row = (await client.query(text, params)).rows[0];
    return row ? (camelRow(row) as T) : undefined;
  },
});

/** Column names arrive in camelCase: price_paise is read as pricePaise. */
export const db = wrap(pool);

const retryable = new Set(["40001", "40P01"]);

/**
 * Runs `work` in one transaction. A deadlock is retried, so `work` must not have effects outside the
 * database; do those after the transaction.
 */
export async function transaction<T>(work: (tx: Db) => Promise<T>, attempt = 1): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    // Not awaited: BEGIN leaves together with the first query of `work`.
    const begin = client.query("BEGIN");
    begin.catch(() => {});
    const result = await work(wrap(client));
    await begin;
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((failure: Error) => {
      broken = failure;
    });
    if (attempt < 4 && retryable.has((error as { code?: string }).code ?? "")) {
      await new Promise((resolve) => setTimeout(resolve, 30 * attempt + Math.random() * 50));
      return await transaction(work, attempt + 1);
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

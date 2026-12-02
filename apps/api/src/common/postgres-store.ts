import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { emptyState, type DbState } from '../domain/types.js';
import type { Store } from './store.js';

const { Pool } = pg;
const STATE_ID = 'saha-main';

/**
 * TLS is strict by default: certificates are always verified. `PGSSLMODE=disable`
 * is honoured only outside production, and an explicit CA bundle can be supplied
 * through `PGSSLROOTCERT` (a file path). `rejectUnauthorized: false` is never
 * allowed because it silently disables certificate verification.
 */
function tlsConfig(): false | { rejectUnauthorized: true; ca?: string } {
  const mode = (process.env.PGSSLMODE ?? '').trim().toLowerCase();
  if (mode === 'disable') {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('PGSSLMODE=disable is not allowed in production; TLS is required.');
    }
    return false;
  }
  // Serverless hosts cannot rely on a file being traced into the bundle, so the
  // public CA may be supplied inline (base64 keeps it a single env value).
  const inlineB64 = process.env.PGSSLROOTCA_B64?.trim();
  if (inlineB64) {
    return { rejectUnauthorized: true, ca: Buffer.from(inlineB64, 'base64').toString('utf8') };
  }
  const inline = process.env.PGSSLROOTCA?.trim();
  if (inline) {
    return { rejectUnauthorized: true, ca: inline.replace(/\\n/g, '\n') };
  }
  const caPath = process.env.PGSSLROOTCERT?.trim();
  if (caPath) {
    return { rejectUnauthorized: true, ca: readFileSync(caPath, 'utf8') };
  }
  return { rejectUnauthorized: true };
}

/**
 * Durable PostgreSQL adapter. It keeps a normalized-compatible JSONB document
 * behind a transactional boundary so the existing repository callbacks keep
 * their atomicity without duplicating business logic.
 *
 * ADR-002 still applies to in-memory presence. Multi-process writes are safe
 * because every mutation runs `SELECT ... FOR UPDATE` in one transaction, but
 * `read()` serves the last committed snapshot from this process; the world
 * server remains single-instance by design.
 */
export async function createPostgresStore(connectionString: string): Promise<Store & { close: () => Promise<void> }> {
  if (!connectionString) throw new Error('DATABASE_URL is required for DATA_ADAPTER=postgres');
  const pool = new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX ?? 5),
    ssl: tlsConfig(),
  });
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS saha_state (
        id TEXT PRIMARY KEY,
        state JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query('INSERT INTO saha_state (id, state) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING', [STATE_ID, JSON.stringify(emptyState())]);
  } finally {
    client.release();
  }

  let state: DbState = await load();
  let queue: Promise<unknown> = Promise.resolve();

  async function load(): Promise<DbState> {
    const result = await pool.query<{ state: DbState }>('SELECT state FROM saha_state WHERE id = $1', [STATE_ID]);
    if (!result.rows[0]) return emptyState();
    return { ...emptyState(), ...result.rows[0].state };
  }

  const run = async (fn: (draft: DbState) => unknown): Promise<unknown> => {
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      // Re-read inside the lock: another instance may have committed since this
      // process last refreshed, and writing a stale snapshot would lose data.
      const current = await tx.query<{ state: DbState }>(
        'SELECT state FROM saha_state WHERE id = $1 FOR UPDATE', [STATE_ID],
      );
      const base = current.rows[0]
        ? { ...emptyState(), ...current.rows[0].state }
        : emptyState();
      const draft = structuredClone(base);
      const result = await fn(draft);
      await tx.query('UPDATE saha_state SET state = $2::jsonb, updated_at = now() WHERE id = $1', [STATE_ID, JSON.stringify(draft)]);
      await tx.query('COMMIT');
      state = draft;
      return result;
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
    }
  };

  return {
    kind: 'postgres',
    file: null,
    read: (fn) => fn(structuredClone(state)),
    mutate: (fn) => {
      const next = queue.then(() => run(fn), () => run(fn));
      queue = next.catch(() => undefined);
      return next as Promise<never>;
    },
    refresh: async () => {
      const next = queue.then(
        async () => { state = await load(); },
        async () => { state = await load(); },
      );
      queue = next.catch(() => undefined);
      await next;
    },
    reset: () => {
      throw new Error('reset() is disabled for the PostgreSQL adapter');
    },
    close: () => pool.end(),
  };
}

/** Generates an opaque ticket identifier used by short-lived WS tickets. */
export const newTicketId = (): string => randomUUID();

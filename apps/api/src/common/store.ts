import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { emptyState, type DbState } from '../domain/types.js';
import { createPostgresStore } from './postgres-store.js';

export interface Store {
  kind: 'local-json' | 'postgres' | 'memory';
  read<T>(fn: (state: DbState) => T): T;
  mutate<T>(fn: (draft: DbState) => T): Promise<T>;
  /**
   * Reloads the committed snapshot. Long-lived servers do not need it, but a
   * serverless host runs several instances and each request must observe writes
   * committed by the others.
   */
  refresh?(): Promise<void>;
  reset(): void;
  readonly file: string | null;
  /** Optional pool shutdown hook for long-lived adapters. */
  close?(): Promise<void>;
}

/**
 * Local development / demonstration adapter.
 * Serialized, transactional mutations over a deep-cloned draft with atomic
 * JSON persistence. Presence is deliberately NOT persisted here: it lives in
 * the in-memory world registry (ADR-002).
 */
export function createStore(file: string | null = null): Store {
  let state: DbState = load(file);
  let queue: Promise<unknown> = Promise.resolve();

  function load(path: string | null): DbState {
    if (!path) return emptyState();
    const full = resolve(path);
    if (!existsSync(full)) return emptyState();
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8')) as Partial<DbState>;
      return { ...emptyState(), ...parsed };
    } catch (error) {
      // Fail closed: never silently replace a customer's data with an empty store.
      throw new Error(`Unable to read data file ${full}: ${(error as Error).message}`);
    }
  }

  function persist(next: DbState): void {
    if (!file) return;
    const full = resolve(file);
    mkdirSync(dirname(full), { recursive: true });
    const tmp = `${full}.${process.pid}.${Date.now()}.tmp`;
    const handle = writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    void handle;
    renameSync(tmp, full);
  }

  return {
    kind: file ? 'local-json' : 'memory',
    file,
    read: (fn) => fn(structuredClone(state)),
    mutate: (fn) => {
      const run = async (): Promise<unknown> => {
        const draft = structuredClone(state);
        const result = await fn(draft);
        persist(draft);
        state = draft;
        return result;
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next as Promise<never>;
    },
    reset: () => {
      state = emptyState();
      persist(state);
    },
  };
}

const isProduction = (): boolean => process.env.NODE_ENV === 'production';

export let store: Store = createStore(
  isProduction() || process.env.DATA_ADAPTER === 'postgres'
    ? null
    : process.env.LOCAL_DATA_FILE ?? './data/store.json',
);

/**
 * Must be awaited before the HTTP server starts. Production fails closed: the
 * local JSON adapter is a development/demo facility and must never silently
 * become the production datastore.
 */
export async function initializeStore(): Promise<void> {
  const adapter = (process.env.DATA_ADAPTER ?? '').trim().toLowerCase();
  if (isProduction() && adapter !== 'postgres') {
    throw new Error('Production requires DATA_ADAPTER=postgres; local JSON storage is disabled.');
  }
  if (adapter !== 'postgres') return;
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required when DATA_ADAPTER=postgres.');
  store = await createPostgresStore(connectionString);
}

/** Entity lookup helpers — all tenant-scoped lookups go through these. */
export const inOrg = <T extends { organizationId: string }>(items: T[], orgId: string): T[] =>
  items.filter((item) => item.organizationId === orgId);

export const findInOrg = <T extends { organizationId: string; id: string }>(
  items: T[], orgId: string, id: string,
): T | undefined => items.find((item) => item.id === id && item.organizationId === orgId);

import { MIN_SESSION_SECRET_LENGTH } from './security.js';

/**
 * Fails fast before the HTTP server binds when production configuration is
 * unsafe. Production must never start on local JSON storage, a weak session
 * secret, missing cookie/CORS origins, or a PostgreSQL connection without TLS.
 */
export function assertProductionConfig(): void {
  if (process.env.NODE_ENV !== 'production') return;

  const problems: string[] = [];
  const adapter = (process.env.DATA_ADAPTER ?? '').trim().toLowerCase();
  if (adapter !== 'postgres') {
    problems.push('DATA_ADAPTER=postgres is required in production (local JSON storage is disabled)');
  }
  if (!process.env.DATABASE_URL?.trim()) {
    problems.push('DATABASE_URL is required in production');
  }
  if ((process.env.SESSION_SECRET ?? '').length < MIN_SESSION_SECRET_LENGTH) {
    problems.push(`SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters in production`);
  }
  if (!process.env.APP_URL?.trim()) {
    problems.push('APP_URL is required in production (comma-separated browser origins)');
  }
  if ((process.env.COOKIE_SECURE ?? '').trim().toLowerCase() !== 'true') {
    problems.push('COOKIE_SECURE=true is required in production');
  }
  if ((process.env.COOKIE_SAMESITE ?? '').trim().toLowerCase() !== 'none') {
    problems.push('COOKIE_SAMESITE=none is required in production for the split Vercel/API deployment');
  }
  if (!process.env.CREDENTIAL_MASTER_KEY?.trim()) {
    problems.push('CREDENTIAL_MASTER_KEY is required in production');
  }
  if ((process.env.PGSSLMODE ?? '').trim().toLowerCase() === 'disable') {
    problems.push('PGSSLMODE=disable is not allowed in production; TLS is required');
  }

  if (problems.length) {
    throw new Error(`Invalid production configuration:\n - ${problems.join('\n - ')}`);
  }
}

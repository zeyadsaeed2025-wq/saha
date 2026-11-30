import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertProductionConfig } from '../common/config.js';
import { sessionSecret } from '../common/security.js';

const complete = (): void => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('DATA_ADAPTER', 'postgres');
  vi.stubEnv('DATABASE_URL', 'postgresql://user:pass@db.invalid:5432/saha');
  vi.stubEnv('SESSION_SECRET', '0123456789abcdef0123456789abcdef');
  vi.stubEnv('APP_URL', 'https://saha.example');
  vi.stubEnv('COOKIE_SECURE', 'true');
  vi.stubEnv('COOKIE_SAMESITE', 'none');
  vi.stubEnv('CREDENTIAL_MASTER_KEY', 'ab'.repeat(32));
  vi.stubEnv('PGSSLMODE', 'verify-full');
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('production configuration guards (no database connection)', () => {
  it('fails closed when production settings are missing', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATA_ADAPTER', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('SESSION_SECRET', '');
    vi.stubEnv('APP_URL', '');
    vi.stubEnv('CREDENTIAL_MASTER_KEY', '');
    expect(() => assertProductionConfig()).toThrow(/DATA_ADAPTER=postgres/);
    expect(() => assertProductionConfig()).toThrow(/DATABASE_URL/);
    expect(() => assertProductionConfig()).toThrow(/SESSION_SECRET/);
  });

  it('rejects disabling TLS in production', () => {
    complete();
    vi.stubEnv('PGSSLMODE', 'disable');
    expect(() => assertProductionConfig()).toThrow(/TLS is required/);
  });

  it('requires secure cross-site cookie settings', () => {
    complete();
    vi.stubEnv('COOKIE_SECURE', 'false');
    vi.stubEnv('COOKIE_SAMESITE', 'lax');
    expect(() => assertProductionConfig()).toThrow(/COOKIE_SECURE=true/);
    expect(() => assertProductionConfig()).toThrow(/COOKIE_SAMESITE=none/);
  });

  it('accepts a complete production configuration', () => {
    complete();
    expect(() => assertProductionConfig()).not.toThrow();
  });

  it('never uses the deterministic session secret in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SESSION_SECRET', 'too-short');
    expect(() => sessionSecret()).toThrow(/SESSION_SECRET/);
  });
});

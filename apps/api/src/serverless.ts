import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Express } from 'express';
import { createApp } from './app.js';
import { initializeStore, store } from './common/store.js';
import { assertProductionConfig } from './common/config.js';
import { credentialMasterKey } from './common/secrets.js';

/**
 * Vercel Functions entry point. The container entry (`main.ts`) owns the world
 * WebSocket server and the attendance timer; serverless invocations are
 * short-lived, so only the HTTP application is mounted here.
 *
 * Initialization is memoised per instance: a cold start validates production
 * configuration once, then every request only refreshes the committed snapshot
 * so writes from other instances are visible immediately.
 */
let appPromise: Promise<Express> | null = null;

async function app(): Promise<Express> {
  if (!appPromise) {
    appPromise = (async () => {
      assertProductionConfig();
      credentialMasterKey();
      await initializeStore();
      return createApp();
    })().catch((error: unknown) => {
      appPromise = null;
      throw error;
    });
  }
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const application = await app();
  await store.refresh?.();
  application(req, res);
}

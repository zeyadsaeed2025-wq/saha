import { createServer } from 'node:http';
import { createApp } from './app.js';
import { initializeStore, store } from './common/store.js';
import { SESSION_COOKIE } from './common/middleware.js';
import { attachWorldServer } from './modules/world/socket.js';
import { startAttendanceJob } from './modules/attendance/jobs.js';
import { credentialMasterKey } from './common/secrets.js';
import { assertProductionConfig } from './common/config.js';

if (!process.env.VITEST) {
  try {
    // Fail fast before listening: production must never start with unsafe
    // defaults (local JSON, weak secrets, missing origins, non-TLS database).
    assertProductionConfig();
    // A missing vault key must never silently fall back to the development key.
    credentialMasterKey();

    const port = Number(process.env.PORT ?? 4000);
    await initializeStore();
    const server = createServer(createApp());
    attachWorldServer(server);
    startAttendanceJob(Number(process.env.ATTENDANCE_JOB_MS ?? 60_000));

    server.listen(port, () => {
      console.log(`[saha] API + world server listening on port ${port}`);
      console.log(`[saha] data adapter: ${store.kind}`);
      console.log(`[saha] session cookie: ${SESSION_COOKIE}`);
    });

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[saha] received ${signal}; shutting down`);
      server.close();
      await store.close?.();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
  } catch (error) {
    console.error(`[saha] failed to start: ${(error as Error).message}`);
    process.exit(1);
  }
}

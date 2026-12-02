/**
 * Vercel file-system route: every /api/* request is served by the compiled
 * Express application. `npm run build:api` produces the imported module before
 * Vercel traces and bundles this function.
 */
import handler from '../apps/api/dist/serverless.js';

export default handler;

import { createApp } from './adapters/http/app.js';
import { pool } from './adapters/db/postgres.js';

const PORT = Number(process.env.PORT || 8001);
const INSTANCE_ID = process.env.INSTANCE_ID || `api-${PORT}`;

const app = createApp();
const server = app.listen(PORT, () => {
  console.log(`[${INSTANCE_ID}] CHA-BAGAN OPS API listening on http://localhost:${PORT}`);
});

let shuttingDown = false;
function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[${INSTANCE_ID}] Received ${signal}, draining connections...`);
  server.close(async () => {
    try {
      await pool.end();
      console.log(`[${INSTANCE_ID}] PostgreSQL pool closed. Exiting cleanly.`);
      process.exit(0);
    } catch (err) {
      console.error(`[${INSTANCE_ID}] Error closing pool:`, err);
      process.exit(1);
    }
  });
  setTimeout(() => {
    console.error(`[${INSTANCE_ID}] Forced shutdown after 10s drain timeout.`);
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

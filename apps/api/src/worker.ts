import { pool, PostgresAuditStore } from './adapters/db/postgres.js';

const WORKER_ID = `worker-${process.pid}`;
const audit = new PostgresAuditStore();
let running = true;

async function beat() {
  await pool.query(
    `INSERT INTO worker_heartbeats (worker_id, last_seen_at, status, meta)
     VALUES ($1, now(), 'ALIVE', $2)
     ON CONFLICT (worker_id) DO UPDATE SET last_seen_at=now(), status='ALIVE', meta=$2`,
    [WORKER_ID, JSON.stringify({ pid: process.pid })]
  );
}

async function processNextOutboxBatch(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT * FROM transactional_outbox
       WHERE status IN ('PENDING', 'FAILED') AND next_attempt_at <= now() AND attempts < 5
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 5`
    );

    for (const row of res.rows) {
      try {
        await client.query(`UPDATE transactional_outbox SET status='PROCESSING', locked_by=$1, attempts=attempts+1 WHERE id=$2`, [
          WORKER_ID,
          row.id,
        ]);

        const payload = row.payload ?? {};
        await audit.appendHistory(
          {
            entityType: 'action',
            entityId: String(payload.incidentId ?? row.aggregate_id),
            eventType: 'outbox_dispatched',
            actor: WORKER_ID,
            actorRole: 'worker',
            afterValues: payload,
            note: `Outbox event ${row.event_type} processed asynchronously by ${WORKER_ID}`,
          },
          client
        );

        await client.query(`UPDATE transactional_outbox SET status='DONE', processed_at=now() WHERE id=$1`, [row.id]);
      } catch (err) {
        await client.query(
          `UPDATE transactional_outbox SET status='FAILED', next_attempt_at=now() + interval '10 seconds' WHERE id=$1`,
          [row.id]
        );
        console.error(`[${WORKER_ID}] Outbox item ${row.id} failed:`, err);
      }
    }

    await client.query('COMMIT');
    return res.rows.length;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function loop() {
  console.log(`[${WORKER_ID}] Transactional Outbox Worker started.`);
  while (running) {
    try {
      await beat();
      const n = await processNextOutboxBatch();
      if (n > 0) console.log(`[${WORKER_ID}] Processed ${n} outbox job(s).`);
    } catch (err) {
      console.error(`[${WORKER_ID}] Loop error:`, err);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

process.on('SIGINT', async () => {
  running = false;
  await pool.end();
  process.exit(0);
});

loop();

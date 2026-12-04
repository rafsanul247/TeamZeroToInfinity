import { ingestScenarioRun } from './seeder.js';
import { pool } from './postgres.js';

const DEFAULT_SCENARIOS = [
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H',
  'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R',
  'variants/http2',
  'variants/stats-missing',
  'variants/ambient-waypoint',
  'variants/gitops-revert-conflict',
  'variants/gitops-sync-window',
  'variants/gitops-flux-slow',
  'variants/authorship-ambiguity',
];

async function main() {
  const only = process.argv[2];
  const list = only ? [only] : DEFAULT_SCENARIOS;
  console.log(`Seeding ${list.length} scenario(s) into PostgreSQL...`);
  for (const code of list) {
    // Store full 30k rows for A-H so interactive SLO recompute works on full Part I data!
    const storeRequests = code.length === 1 && 'ABCDEFGH'.includes(code);
    const { incidentId } = await ingestScenarioRun(code, { storeRequests });
    console.log(`  [OK] ${code} -> ${incidentId}`);
  }
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

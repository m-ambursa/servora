// After loadtest/webhooks.js: every acknowledged delivery must be stored once and processed.
//
//   node loadtest/verify-webhooks.mjs <run-id> <deliveries sent> [timeout seconds]
//
// Reads DATABASE_URL (the API's database). Prints how long the workers took to drain.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [runId, sentArg, timeoutArg = '300'] = process.argv.slice(2);
if (!runId || !sentArg) {
  console.error('usage: verify-webhooks.mjs <run-id> <sent> [timeout-seconds]');
  process.exit(2);
}
const sent = Number(sentArg);
const apiDir = fileURLToPath(new URL('../apps/api/', import.meta.url));
const pg = (await import(pathToFileURL(createRequire(`${apiDir}package.json`).resolve('pg')).href))
  .default;
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const like = `charge.success:${runId}-%`;
const counts = async () =>
  (
    await db.query(
      `SELECT count(*)::int AS stored,
              count(processed_at)::int AS processed,
              count(DISTINCT external_event_id)::int AS distinct_events,
              max(processed_at) - min(received_at) AS span
         FROM webhook_events WHERE source = 'PAYSTACK' AND external_event_id LIKE $1`,
      [like],
    )
  ).rows[0];

const started = Date.now();
let c = await counts();
while (c.processed < sent && Date.now() - started < Number(timeoutArg) * 1000) {
  await new Promise((r) => setTimeout(r, 2000));
  c = await counts();
}
await db.end();
console.log(JSON.stringify({ runId, sent, ...c, waitedSeconds: (Date.now() - started) / 1000 }));
const ok = c.stored === sent && c.distinct_events === sent && c.processed === sent;
console.log(ok ? 'OK: no deliveries lost; all processed' : 'FAIL: lost or unprocessed deliveries');
process.exit(ok ? 0 : 1);

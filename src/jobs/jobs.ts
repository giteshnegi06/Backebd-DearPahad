import { db } from "../db/pool.js";
import { sendQueuedEmails } from "../lib/email.js";
import { logger } from "../lib/logger.js";
import { cancelUnpaidOrders } from "../modules/orders/orders.service.js";

async function cleanUp() {
  await Promise.all([
    db.rows("DELETE FROM verifications WHERE expires_at < now() - interval '1 day'"),
    db.rows("DELETE FROM sessions WHERE expires_at < now() - interval '30 days'"),
    db.rows("DELETE FROM notifications WHERE created_at < now() - interval '180 days'"),
  ]);
}

type Job = { name: string; seconds: number; work: () => Promise<unknown>; afterChanges?: boolean };
const jobs: Job[] = [
  { name: "cancel unpaid orders", seconds: 60, work: cancelUnpaidOrders },
  { name: "send emails", seconds: 10, work: sendQueuedEmails, afterChanges: true },
  { name: "clean up", seconds: 6 * 3600, work: cleanUp },
];

async function run({ name, work }: Job) {
  try {
    await work();
  } catch (error) {
    logger.error({ err: error, job: name }, "Job failed");
  }
}

/** Runs a job again and again, never twice at the same time. */
function every(job: Job) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    await run(job);
    running = false;
  }, job.seconds * 1000);
  return () => clearInterval(timer);
}

export function startJobs() {
  const stops = jobs.map(every);
  return () => stops.forEach((stop) => stop());
}

const lastRuns = new Map<Job, number>();
/** For hosts without timers. A request that changed something may have queued an email, which goes out at once. */
export async function runDueJobs(changed: boolean) {
  const now = Date.now();
  const due = jobs.filter((job) => (changed && job.afterChanges) || now - (lastRuns.get(job) ?? 0) >= job.seconds * 1000);
  for (const job of due) lastRuns.set(job, now);
  await Promise.all(due.map(run));
}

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

/** Runs a job again and again, never twice at the same time. */
function every(seconds: number, name: string, job: () => Promise<unknown>) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await job();
    } catch (error) {
      logger.error({ err: error, job: name }, "Job failed");
    } finally {
      running = false;
    }
  }, seconds * 1000);
  return () => clearInterval(timer);
}

export function startJobs() {
  const stops = [
    every(60, "cancel unpaid orders", cancelUnpaidOrders),
    every(10, "send emails", sendQueuedEmails),
    every(6 * 3600, "clean up", cleanUp),
  ];
  return () => stops.forEach((stop) => stop());
}

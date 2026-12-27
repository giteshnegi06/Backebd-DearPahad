import { createServer } from "node:http";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { pool } from "./db/pool.js";
import { startJobs } from "./jobs/jobs.js";
import { logger } from "./lib/logger.js";
import { getCatalog } from "./modules/catalog/catalog.service.js";
import { getSettings } from "./modules/settings/settings.service.js";
import { startSocket, stopSocket } from "./realtime/socket.js";

const server = createServer(createApp());
startSocket(server);
const stopJobs = startJobs();

// Fills the memory and opens connections, so the first visitor does not wait for the database.
await Promise.all([getCatalog(), getSettings(), ...Array.from({ length: 4 }, () => pool.query("SELECT 1"))]).catch((error) => logger.error({ err: error }, "The database did not answer"));
server.listen(env.PORT, () => {
  logger.info(`API            ${env.API_URL}/api/v1`);
  if (env.ENABLE_DOCS) logger.info(`Documentation  ${env.API_URL}/api/docs and ${env.API_URL}/api/docs/admin`);
});

/** Finishes running requests before the process ends. */
async function stop() {
  stopJobs();
  setTimeout(() => process.exit(1), 10_000).unref();
  await stopSocket();
  server.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

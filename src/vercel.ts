import { createRequire } from "node:module";
import { attachDatabasePool, waitUntil } from "@vercel/functions";
import express from "express";
import { createApp } from "./app.js";
import { pool } from "./db/pool.js";
import { runDueJobs } from "./jobs/jobs.js";

// Vercel only uploads files it finds named in the code. The documentation pages need these.
const require = createRequire(import.meta.url);
require.resolve("swagger-ui-dist/swagger-ui.css");
require.resolve("swagger-ui-dist/swagger-ui-bundle.js");
require.resolve("swagger-ui-dist/swagger-ui-standalone-preset.js");
require.resolve("swagger-ui-dist/favicon-16x16.png");
require.resolve("swagger-ui-dist/favicon-32x32.png");

/**
 * The API as a Vercel function. It is stopped between requests, so timers do not run: repeating work is
 * done after answers instead. Socket.IO needs a server that keeps running, so there are no live updates.
 */
const app = express();
app.disable("x-powered-by");
attachDatabasePool(pool);

app.use((req, res, next) => {
  const changed = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  waitUntil(new Promise<void>((resolve) => res.once("close", resolve)).then(() => runDueJobs(changed)));
  next();
});
app.use(createApp());

export default app;

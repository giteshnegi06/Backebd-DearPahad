import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pool } from "./pool.js";

const folder = path.resolve(import.meta.dirname, "../../migrations");

/** Runs every file of /migrations that has not run yet, each in its own transaction. */
export async function migrate(log: (text: string) => void = console.log) {
  const client = await pool.connect();
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const files = (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort();
    for (const name of files) {
      await client.query("BEGIN");
      try {
        // Two servers starting at once must not run the same file twice.
        await client.query("SELECT pg_advisory_xact_lock(727274)");
        const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
        if (!done.rowCount) {
          await client.query(await readFile(path.join(folder, name), "utf8"));
          await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
          log(`Applied ${name}`);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate();
  await pool.end();
}

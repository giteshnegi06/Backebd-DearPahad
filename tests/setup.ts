import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll } from "vitest";
import { testEnv, url } from "./global.js";

// Every test file gets a fresh copy of the seeded shop.
const name = `shop_${randomUUID().replaceAll("-", "")}`;
const admin = new pg.Client({ connectionString: url("postgres") });
await admin.connect();
for (let attempt = 1; ; attempt++)
  try {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template_shop`);
    break;
  } catch (error) {
    // Only one copy can be made at a time.
    if (attempt === 40) throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
await admin.end();
Object.assign(process.env, testEnv(url(name), path.join(tmpdir(), `dearpahad-uploads-${name}`)));

afterAll(async () => {
  const { pool } = await import("../src/db/pool.js");
  await pool.end();
});

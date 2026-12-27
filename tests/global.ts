import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import EmbeddedPostgres from "embedded-postgres";

export const port = 54329;
const url = (name: string) => `postgresql://test:test@127.0.0.1:${port}/${name}`;

/** Starts a Postgres of its own for the tests. The database in .env is never used. */
export default async function setup() {
  const folder = mkdtempSync(path.join(tmpdir(), "dearpahad-test-"));
  const postgres = new EmbeddedPostgres({
    databaseDir: folder,
    user: "test",
    password: "test",
    port,
    persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-c", "max_connections=200", "-c", "fsync=off"],
    onLog: () => {},
  });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase("template_shop");
  // In a process of its own, so that no connection to the template stays open.
  execFileSync("npx", ["tsx", "src/db/seed.ts"], {
    env: { ...process.env, ...testEnv(url("template_shop"), folder) },
    stdio: ["ignore", "ignore", "inherit"],
  });
  return async () => {
    await postgres.stop();
    rmSync(folder, { recursive: true, force: true });
  };
}

export const testEnv = (databaseUrl: string, folder: string) => ({
  NODE_ENV: "test",
  DATABASE_URL: databaseUrl,
  JWT_SECRET: "only-for-tests-only-for-tests-only-for-tests",
  OTP_MODE: "default",
  DEFAULT_OTP: "1234",
  BREVO_API_KEY: "",
  EMAIL_FROM: "",
  STORE_URL: "http://localhost:3000",
  STORE_ORIGINS: "http://localhost:3000",
  ADMIN_ORIGINS: "http://localhost:5173",
  API_URL: "http://localhost:4000",
  ADMIN_EMAIL: "admin@test.example",
  ADMIN_PASSWORD: "admin-password-1",
  UPLOAD_DIR: path.join(folder, "uploads"),
});
export { url };

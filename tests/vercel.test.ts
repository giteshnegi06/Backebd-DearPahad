import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

// Has to happen before the settings are read.
Object.assign(process.env, { OTP_MODE: "brevo", BREVO_API_KEY: "test-key", EMAIL_FROM: "shop@test.example" });
const { db } = await import("./helpers.js");
const { default: app } = await import("../index.js");
afterEach(() => vi.unstubAllGlobals());

const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

describe("on Vercel", () => {
  it("answers", async () => {
    expect((await request(app).get("/")).body.status).toBe("ok");
    expect((await request(app).get("/api/v1/products")).status).toBe(200);
    expect((await request(app).get("/nothing")).status).toBe(404);
  });

  it("sends waiting emails after a request that changes something, not after others", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 201 }));
    const status = async () => (await db.one("SELECT status FROM email_outbox WHERE subject = 'Hello'"))!.status;
    // The very first request runs every job.
    await request(app).get("/");
    await settle();
    await db.rows("INSERT INTO email_outbox (to_email, subject, html) VALUES ('a@test.example', 'Hello', '<p>Hi</p>')");
    await request(app).get("/");
    await settle();
    expect(await status()).toBe("queued");
    await request(app).post("/api/v1/nothing");
    await vi.waitFor(async () => expect(await status()).toBe("sent"));
  });
});

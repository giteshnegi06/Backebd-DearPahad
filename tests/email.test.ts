import { afterEach, describe, expect, it, vi } from "vitest";

// Has to happen before the settings are read.
Object.assign(process.env, { OTP_MODE: "brevo", BREVO_API_KEY: "test-key", EMAIL_FROM: "shop@test.example" });
const { guest, db, password } = await import("./helpers.js");
const { sendQueuedEmails } = await import("../src/lib/email.js");

type Mail = { to: { email: string }[]; subject: string; htmlContent: string };
const fakeBrevo = (status = 201) => {
  const mails: Mail[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string>; body: string }) => {
    expect(url).toBe("https://api.brevo.com/v3/smtp/email");
    expect(init.headers["api-key"]).toBe("test-key");
    mails.push(JSON.parse(init.body));
    return new Response("{}", { status });
  });
  return mails;
};
afterEach(() => vi.unstubAllGlobals());

describe("with Brevo", () => {
  it("sends a random six-digit code, and 1234 no longer works", async () => {
    const mails = fakeBrevo();
    const start = await guest.post("/auth/signup", { name: "<b>Tara</b>", email: "tara@test.example", password });
    expect(start.body.data.otpLength).toBe(6);
    const code = mails[0]!.subject.match(/^\d{6}/)![0];
    expect(mails[0]!.to).toEqual([{ email: "tara@test.example" }]);
    const verify = (otp: string) => guest.post("/auth/verify-email", { verificationId: start.body.data.verificationId, otp });
    expect((await verify("1234")).status).toBe(400);
    expect((await verify(code)).status).toBe(201);
  });

  it("tries failed emails again and gives up after five times", async () => {
    await db.rows("INSERT INTO email_outbox (to_email, subject, html) VALUES ('a@test.example', 'Hello', '<p>Hi</p>')");
    const state = () => db.one("SELECT status, attempts FROM email_outbox WHERE subject = 'Hello'");
    fakeBrevo(500);
    await sendQueuedEmails();
    expect(await state()).toEqual({ status: "queued", attempts: 1 });
    await sendQueuedEmails();
    expect(await state()).toEqual({ status: "queued", attempts: 1 });
    await db.rows("UPDATE email_outbox SET next_try_at = now()");
    const mails = fakeBrevo();
    await Promise.all([sendQueuedEmails(), sendQueuedEmails()]);
    expect(mails).toHaveLength(1);
    expect(await state()).toEqual({ status: "sent", attempts: 2 });
    await db.rows("UPDATE email_outbox SET status = 'queued', attempts = 4, next_try_at = now()");
    fakeBrevo(500);
    await sendQueuedEmails();
    expect(await state()).toEqual({ status: "failed", attempts: 5 });
  });
});

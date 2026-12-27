import { emailEnabled, env } from "../config/env.js";
import { db } from "../db/pool.js";
import { escapeHtml } from "./format.js";
import { logger } from "./logger.js";

/** Sends one email through Brevo. */
export async function sendEmail(to: string, subject: string, html: string) {
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: env.EMAIL_FROM, name: env.EMAIL_FROM_NAME },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Brevo answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
}

/** Every text is escaped here, so callers pass plain text. */
export function emailPage(title: string, paragraphs: string[], button?: { text: string; url: string }) {
  return `<!doctype html><html lang="en"><body style="margin:0;background:#f5f0e6;font-family:Arial,sans-serif;color:#2b1e17">
<div style="max-width:560px;margin:0 auto;padding:32px 20px">
<p style="font-size:20px;font-weight:bold;color:#1b2e21;margin:0 0 20px">dearpahad</p>
<div style="background:#fffaf0;border:1px solid #dfd7c7;border-radius:12px;padding:28px">
<h1 style="font-size:22px;margin:0 0 16px;color:#1b2e21">${escapeHtml(title)}</h1>
${paragraphs.map((text) => `<p style="font-size:15px;line-height:1.55;margin:0 0 14px;white-space:pre-line">${escapeHtml(text)}</p>`).join("\n")}
${button ? `<p style="margin:22px 0 0"><a href="${escapeHtml(button.url)}" style="background:#1b2e21;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold;display:inline-block">${escapeHtml(button.text)}</a></p>` : ""}
</div></div></body></html>`;
}

/** Sends waiting emails. Failed ones are tried again later, five times in all. */
export async function sendQueuedEmails() {
  if (!emailEnabled) return;
  // Taking a row also moves its next try, so two servers never send the same email.
  const emails = await db.rows<{ id: string; toEmail: string; subject: string; html: string; attempts: number }>(
    `UPDATE email_outbox SET attempts = attempts + 1, next_try_at = now() + (interval '1 minute' * 3 ^ attempts)
      WHERE id IN (SELECT id FROM email_outbox WHERE status = 'queued' AND next_try_at <= now()
                    ORDER BY next_try_at LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING id, to_email, subject, html, attempts`,
  );
  for (const { id, toEmail, subject, html, attempts } of emails) {
    try {
      await sendEmail(toEmail, subject, html);
      await db.rows("UPDATE email_outbox SET status = 'sent', sent_at = now() WHERE id = $1", [id]);
    } catch (error) {
      logger.warn({ err: error, id }, "Email was not sent");
      await db.rows("UPDATE email_outbox SET last_error = $2, status = $3 WHERE id = $1", [
        id,
        String(error).slice(0, 500),
        attempts >= 5 ? "failed" : "queued",
      ]);
    }
  }
}

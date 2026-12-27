import { randomInt } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import type { CookieOptions, Request, Response } from "express";
import { env, isProduction } from "../../config/env.js";
import { type Db, db, transaction } from "../../db/pool.js";
import { audit } from "../../lib/audit.js";
import { emailPage, sendEmail } from "../../lib/email.js";
import { ApiError, badRequest, conflict, forbidden, tooMany, unauthorized } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { checkPassword, hashPassword } from "../../lib/password.js";
import { sendSmsCode } from "../../lib/sms.js";
import {
  accessTokenSeconds,
  type Audience,
  randomToken,
  sameText,
  sha256,
  signAccessToken,
} from "../../lib/tokens.js";
import { forgetSession, type Role } from "../../middleware/auth.js";
import { endSessionSockets } from "../../realtime/socket.js";

export type Profile = {
  id: string;
  /** Empty right after the first sign-in with a code, until the person tells their name. */
  name: string;
  email: string | null;
  phone: string | null;
  phoneVerified: boolean;
  username: string | null;
  role: Role;
  createdAt: string;
};
const columnsOf = (table: string) =>
  `${table}.id, ${table}.name, ${table}.email, ${table}.phone, ${table}.phone_verified_at IS NOT NULL AS phone_verified,
   ${table}.username, ${table}.role, ${table}.created_at`;
export const profileColumns = columnsOf("users");

// ── Refresh cookie ──
const day = 86_400_000;
const cookieName = { store: "dp_refresh", admin: "dp_admin_refresh" };
const cookieOptions = (audience: Audience): CookieOptions => ({
  httpOnly: true,
  secure: isProduction || env.COOKIE_SAME_SITE === "none",
  sameSite: env.COOKIE_SAME_SITE,
  // Sent only to the sign-in endpoints, not with every request.
  path: audience === "admin" ? "/api/v1/admin/auth" : "/api/v1/auth",
});
const setCookie = (res: Response, audience: Audience, token: string) =>
  res.cookie(cookieName[audience], token, { ...cookieOptions(audience), maxAge: env.REFRESH_TOKEN_DAYS * day });
export const clearCookie = (res: Response, audience: Audience) =>
  res.clearCookie(cookieName[audience], cookieOptions(audience));

/** The cookie is sent by the browser itself, so other websites must not be able to trigger its use. */
function checkOrigin(req: Request, audience: Audience) {
  const { origin } = req.headers;
  if (origin && !(audience === "admin" ? env.ADMIN_ORIGINS : env.STORE_ORIGINS).includes(origin)) throw forbidden();
}

// ── Sessions ──
const blocked = () => new ApiError(403, "ACCOUNT_BLOCKED", "This account is blocked. Please contact us.");
const tokens = (user: Profile, sessionId: string, audience: Audience) => ({
  user,
  accessToken: signAccessToken(user.id, sessionId, audience),
  expiresIn: accessTokenSeconds,
});

/** Starts a session on this device: the refresh token goes into the cookie, the access token to the app. */
export async function startSession(user: Profile, audience: Audience, req: Request, res: Response, using: Db = db) {
  const secret = randomToken();
  const session = await using.one<{ id: string }>(
    `WITH seen AS (UPDATE users SET last_login_at = now() WHERE id = $1)
     INSERT INTO sessions (user_id, audience, token_hash, expires_at, user_agent, ip)
     VALUES ($1, $2, $3, now() + make_interval(days => $4), $5, $6) RETURNING id`,
    [user.id, audience, sha256(secret), env.REFRESH_TOKEN_DAYS, req.headers["user-agent"]?.slice(0, 300), req.ip],
  );
  setCookie(res, audience, `${session!.id}.${secret}`);
  return tokens(user, session!.id, audience);
}

/** Customers sign in with their email, staff also with their username. */
export async function login(login: string, password: string, audience: Audience, req: Request, res: Response) {
  const user = await db.one<Profile & { passwordHash: string | null; status: string }>(
    `SELECT ${profileColumns}, password_hash, status FROM users WHERE ${audience === "admin" ? "$1 IN (email, username)" : "email = $1"}`,
    [login],
  );
  const correct = await checkPassword(password, user?.passwordHash);
  // Customers get the same answer on the admin page as someone without an account.
  if (!user || !correct || (audience === "admin" && user.role === "customer"))
    throw unauthorized("WRONG_CREDENTIALS", `The ${audience === "admin" ? "username" : "email"} or password is wrong.`);
  if (user.status !== "active") throw blocked();
  const { passwordHash: _hash, status: _status, ...profile } = user;
  return startSession(profile, audience, req, res);
}

/** Two tabs may refresh with the same token at the same moment. That is fine for this long. */
const reuseGraceMs = 30_000;

/** Exchanges the refresh token for new tokens. An old one that comes back later was stolen, which ends the session. */
export async function refresh(audience: Audience, req: Request, res: Response) {
  checkOrigin(req, audience);
  const ended = unauthorized("SESSION_ENDED", "Your session has ended. Please sign in again.");
  const [id = "", secret = ""] = String(req.cookies?.[cookieName[audience]] ?? "").split(".");
  if (!/^[0-9a-f-]{36}$/.test(id) || !secret) throw ended;

  const hash = sha256(secret);
  const next = randomToken();
  const result = await transaction(async (tx) => {
    const session = await tx.one<Profile & { tokenHash: string; previousTokenHash: string | null; rotatedAt: string }>(
      `SELECT ${columnsOf("u")}, s.token_hash, s.previous_token_hash, s.rotated_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.audience = $2 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'
          FOR UPDATE OF s`,
      [id, audience],
    );
    if (!session) return "ended" as const;
    const { tokenHash, previousTokenHash, rotatedAt, ...user } = session;
    if (sameText(hash, tokenHash)) {
      await tx.rows(
        `UPDATE sessions SET token_hash = $2, previous_token_hash = $3, rotated_at = now(),
                expires_at = now() + make_interval(days => $4) WHERE id = $1`,
        [id, sha256(next), tokenHash, env.REFRESH_TOKEN_DAYS],
      );
      return { user, rotated: true };
    }
    if (previousTokenHash && sameText(hash, previousTokenHash)) {
      if (Date.now() - Date.parse(rotatedAt) < reuseGraceMs) return { user, rotated: false };
      await tx.rows("UPDATE sessions SET revoked_at = now() WHERE id = $1", [id]);
      return "stolen" as const;
    }
    return "ended" as const;
  });

  if (result === "stolen") {
    logger.warn({ sessionId: id }, "An old refresh token was used again. The session was ended.");
    dropSessions([id]);
  }
  if (typeof result === "string") {
    clearCookie(res, audience);
    throw ended;
  }
  // The tab that was faster has already received the new cookie.
  if (result.rotated) setCookie(res, audience, `${id}.${next}`);
  return tokens(result.user, id, audience);
}

function dropSessions(ids: string[]) {
  for (const id of ids) {
    forgetSession(id);
    endSessionSockets(id);
  }
}

export async function endSession(sessionId: string) {
  await db.rows("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [sessionId]);
  dropSessions([sessionId]);
}

export async function logout(audience: Audience, req: Request, res: Response) {
  checkOrigin(req, audience);
  const [id = "", secret = ""] = String(req.cookies?.[cookieName[audience]] ?? "").split(".");
  if (/^[0-9a-f-]{36}$/.test(id) && secret) {
    const ended = await db.one<{ id: string }>(
      "UPDATE sessions SET revoked_at = now() WHERE id = $1 AND $2 IN (token_hash, previous_token_hash) RETURNING id",
      [id, sha256(secret)],
    );
    if (ended) dropSessions([id]);
  }
  clearCookie(res, audience);
}

/** Signs a person out everywhere, for example after a new password. */
export async function endAllSessions(userId: string, exceptSessionId?: string) {
  const ended = await db.rows<{ id: string }>(
    `UPDATE sessions SET revoked_at = now()
      WHERE user_id = $1 AND revoked_at IS NULL AND id IS DISTINCT FROM $2 RETURNING id`,
    [userId, exceptSessionId ?? null],
  );
  dropSessions(ended.map(({ id }) => id));
}

// ── Codes by email and SMS ──
export const otpMinutes = 10;
const maxAttempts = 5;
const maxSends = 4;
const resendSeconds = 30;
type Purpose = "signup" | "reset_password" | "login" | "contact";
/** Where a code is sent to: an email address or a mobile number. */
export type Contact = { email: string; phone: null } | { email: null; phone: string };

const usesDefault = ({ phone }: Contact) => (phone ? env.SMS_MODE : env.OTP_MODE) === "default";
const newCode = (contact: Contact) =>
  usesDefault(contact) ? env.DEFAULT_OTP : String(randomInt(1_000_000)).padStart(6, "0");
const codeHash = (code: string) => sha256(`${env.JWT_SECRET}:${code}`);

const codeTexts: Record<Purpose, [title: string, note: string]> = {
  signup: ["Confirm your email", "If you did not sign up, you can ignore this email."],
  login: ["Log in to dearpahad", "Never share this code. If you did not ask for it, you can ignore this email."],
  contact: ["Confirm your email", "If you did not ask for this, you can ignore this email."],
  reset_password: ["Reset your password", "If you did not ask for this, ignore this email. Your password stays the same."],
};

async function sendCode(contact: Contact, code: string, purpose: Purpose) {
  if (usesDefault(contact)) return;
  if (contact.phone !== null) return sendSmsCode(contact.phone, code);
  const [title, note] = codeTexts[purpose];
  await sendEmail(
    contact.email,
    `${code} is your dearpahad code`,
    emailPage(title, [`Your code is ${code}. It is valid for ${otpMinutes} minutes.`, note]),
  );
}

const codeSent = (verificationId: string, contact: Contact) => ({
  verificationId,
  otpLength: usesDefault(contact) ? env.DEFAULT_OTP.length : 6,
  expiresInSeconds: otpMinutes * 60,
  resendInSeconds: resendSeconds,
  // Only while no real service sends the codes, which production does not allow.
  ...(usesDefault(contact) && { testCode: env.DEFAULT_OTP }),
});

const byEmail = (email: string): Contact => ({ email, phone: null });

async function startVerification(contact: Contact, purpose: Purpose, payload: object) {
  const code = newCode(contact);
  const row = await db.one<{ id: string }>(
    `INSERT INTO verifications (email, phone, purpose, code_hash, payload, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6)) RETURNING id`,
    [contact.email, contact.phone, purpose, codeHash(code), JSON.stringify(payload), otpMinutes],
  );
  return { id: row!.id, code };
}

/** The account is created only when the code is confirmed, so nobody can occupy a stranger's address. */
export async function signup(input: { name: string; email: string; phone: string | null; password: string }) {
  const [taken, passwordHash] = await Promise.all([
    db.one("SELECT 1 FROM users WHERE email = $1", [input.email]),
    hashPassword(input.password),
  ]);
  if (taken) throw conflict("EMAIL_IN_USE", "An account with this email already exists. Please sign in.");
  const { id, code } = await startVerification(byEmail(input.email), "signup", {
    name: input.name,
    phone: input.phone,
    passwordHash,
  });
  await sendCode(byEmail(input.email), code, "signup");
  return codeSent(id, byEmail(input.email));
}

// waitUntil keeps a Vercel function awake until the code is sent. Elsewhere it does nothing.
const inBackground = (sending: Promise<unknown>) =>
  waitUntil(sending.catch((error) => logger.error({ err: error }, "Code was not sent")));

/** Answers the same whether or not the account exists. */
export async function forgotPassword(email: string) {
  const user = await db.one<{ id: string; role: Role }>(
    "SELECT id, role FROM users WHERE email = $1 AND status = 'active'",
    [email],
  );
  // Staff passwords are reset by an admin.
  const allowed = user?.role === "customer";
  const { id, code } = await startVerification(byEmail(email), "reset_password", { userId: allowed ? user.id : null });
  if (allowed)
    // Not awaited: the time it takes would show that the account exists.
    inBackground(sendCode(byEmail(email), code, "reset_password"));
  return codeSent(id, byEmail(email));
}

export async function resendCode(verificationId: string) {
  const started = await db.one<Contact>("SELECT email, phone FROM verifications WHERE id = $1", [verificationId]);
  const code = started && newCode(started);
  const row =
    code &&
    (await db.one<{ purpose: Purpose; payload: { userId?: string | null } }>(
    `UPDATE verifications
        SET code_hash = $2, attempts = 0, sends = sends + 1, sent_at = now(), expires_at = now() + make_interval(mins => $3)
      WHERE id = $1 AND consumed_at IS NULL AND sends < $4 AND sent_at < now() - make_interval(secs => $5)
        AND created_at > now() - interval '1 hour'
      RETURNING purpose, payload`,
      [verificationId, codeHash(code), otpMinutes, maxSends, resendSeconds],
    ));
  if (!row) throw tooMany(`Please wait ${resendSeconds} seconds between codes, or start again.`);
  if (row.purpose !== "reset_password" || row.payload.userId)
    inBackground(sendCode(started, code, row.purpose));
  return codeSent(verificationId, started);
}

type Verified = Contact & { payload: { name: string; phone: string | null; passwordHash: string; userId: string | null } };

/** Counts the try first, in one statement, so parallel guesses cannot get around the limit. */
async function useCode(verificationId: string, purpose: Purpose, code: string): Promise<Verified> {
  const row = await db.one<Verified & { codeHash: string }>(
    `UPDATE verifications SET attempts = attempts + 1
      WHERE id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now() AND attempts < $3
      RETURNING email, phone, payload, code_hash`,
    [verificationId, purpose, maxAttempts],
  );
  if (!row) throw badRequest("CODE_EXPIRED", "This code has expired. Please ask for a new one.");
  if (!sameText(codeHash(code), row.codeHash)) throw badRequest("WRONG_CODE", "The code is wrong.");
  const consumed = await db.one(
    "UPDATE verifications SET consumed_at = now(), payload = '{}' WHERE id = $1 AND consumed_at IS NULL RETURNING id",
    [verificationId],
  );
  if (!consumed) throw badRequest("CODE_EXPIRED", "This code was already used.");
  return row;
}

export async function verifySignup(verificationId: string, code: string, req: Request, res: Response) {
  const { email, payload } = await useCode(verificationId, "signup", code);
  const user = await db.one<Profile>(
    `INSERT INTO users (email, name, phone, password_hash) VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO NOTHING RETURNING ${profileColumns}`,
    [email, payload.name, payload.phone, payload.passwordHash],
  );
  if (!user) throw conflict("EMAIL_IN_USE", "An account with this email already exists. Please sign in.");
  return startSession(user, "store", req, res);
}

export async function resetPassword(verificationId: string, code: string, password: string) {
  const { payload } = await useCode(verificationId, "reset_password", code);
  if (!payload.userId) throw badRequest("WRONG_CODE", "The code is wrong.");
  await db.rows("UPDATE users SET password_hash = $2 WHERE id = $1 AND role = 'customer'", [
    payload.userId,
    await hashPassword(password),
  ]);
  await endAllSessions(payload.userId);
}

export async function changePassword(userId: string, sessionId: string, current: string, next: string) {
  const user = await db.one<{ passwordHash: string }>("SELECT password_hash FROM users WHERE id = $1", [userId]);
  if (!(await checkPassword(current, user?.passwordHash)))
    throw badRequest("WRONG_PASSWORD", "Your current password is wrong.");
  await db.rows("UPDATE users SET password_hash = $2 WHERE id = $1", [userId, await hashPassword(next)]);
  await endAllSessions(userId, sessionId);
}

// ── Signing in with a code ──
/** Step 1. Says nothing about whether an account exists. */
export async function startLogin(contact: Contact) {
  if (contact.phone && env.SMS_MODE === "off")
    throw badRequest("PHONE_LOGIN_OFF", "Codes by SMS are not available yet. Please use your email address.");
  const { id, code } = await startVerification(contact, "login", {});
  await sendCode(contact, code, "login");
  return codeSent(id, contact);
}

/** Step 2. The first time this also creates the account; the person then only has to tell their name. */
export async function verifyLogin(verificationId: string, code: string, req: Request, res: Response) {
  const { email, phone } = await useCode(verificationId, "login", code);
  const find = () =>
    db.one<Profile & { status: string }>(
      `SELECT ${profileColumns}, status FROM users
        WHERE ${phone ? "phone = $1 AND phone_verified_at IS NOT NULL" : "email = $1"}`,
      [phone ?? email],
    );
  let user = await find();
  if (!user) {
    await db.rows(
      `INSERT INTO users (name, email, phone, phone_verified_at)
       VALUES ('', $1, $2, CASE WHEN $2::text IS NOT NULL THEN now() END) ON CONFLICT DO NOTHING`,
      [email, phone],
    );
    // Also right if a second tab has just created it.
    user = (await find())!;
  }
  const { status, ...profile } = user;
  if (profile.role !== "customer")
    throw new ApiError(403, "STAFF_ACCOUNT", "This belongs to a staff account. Please use another email or mobile number to shop.");
  if (status !== "active") throw blocked();
  return startSession(profile, "store", req, res);
}

// ── Adding or changing the email address or mobile number ──
export async function startContactChange(userId: string, contact: Contact) {
  if (contact.phone && env.SMS_MODE === "off")
    throw badRequest("PHONE_LOGIN_OFF", "Codes by SMS are not available yet.");
  const { id, code } = await startVerification(contact, "contact", { userId });
  await sendCode(contact, code, "contact");
  return codeSent(id, contact);
}

/** Nothing changes before the code is confirmed, so an account never holds an address its owner cannot open. */
export async function verifyContactChange(userId: string, verificationId: string, code: string) {
  const { email, phone, payload } = await useCode(verificationId, "contact", code);
  if (payload.userId !== userId) throw badRequest("CODE_EXPIRED", "This code has expired. Please ask for a new one.");
  try {
    return await db.one<Profile>(
      `UPDATE users SET email = coalesce($2, email), phone = coalesce($3, phone),
              phone_verified_at = CASE WHEN $3::text IS NULL THEN phone_verified_at ELSE now() END
        WHERE id = $1 AND role = 'customer' RETURNING ${profileColumns}`,
      [userId, email, phone],
    );
  } catch (error) {
    if ((error as { code?: string }).code !== "23505") throw error;
    throw conflict("CONTACT_IN_USE", `Another account already uses this ${phone ? "mobile number" : "email address"}. Log in with it instead.`);
  }
}

// ── Staff: own account ──
export type OwnAccount = { name: string; username: string | null; email: string; currentPassword: string };

/** Name, username and email of the person signed in. The password proves that it is really them. */
export async function changeOwnAccount(req: Request, { currentPassword, ...next }: OwnAccount) {
  const { id } = req.signedIn!;
  const user = await db.one<Profile & { passwordHash: string }>(
    `SELECT ${profileColumns}, password_hash FROM users WHERE id = $1`,
    [id],
  );
  if (!(await checkPassword(currentPassword, user?.passwordHash)))
    throw badRequest("WRONG_PASSWORD", "Your current password is wrong.");
  try {
    return await transaction(async (tx) => {
      const { name, username, email } = user!;
      await audit(tx, req, "update", "own_account", id, { before: { name, username, email }, after: next });
      return tx.one<Profile>(
        `UPDATE users SET name = $2, username = $3, email = $4 WHERE id = $1 RETURNING ${profileColumns}`,
        [id, next.name, next.username, next.email],
      );
    });
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code !== "23505") throw error;
    throw constraint?.includes("username")
      ? conflict("USERNAME_IN_USE", "This username is already taken.")
      : conflict("EMAIL_IN_USE", "An account with this email already exists.");
  }
}

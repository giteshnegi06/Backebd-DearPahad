import type { RequestHandler } from "express";
import { db } from "../db/pool.js";
import { Cache } from "../lib/cache.js";
import { forbidden, unauthorized } from "../lib/errors.js";
import { type Audience, readAccessToken } from "../lib/tokens.js";

export type Role = "customer" | "staff" | "admin";
export type Access = "public" | "optional" | "customer" | "staff" | "admin";
export type SignedIn = { id: string; email: string | null; name: string; role: Role; sessionId: string };

declare module "express-serve-static-core" {
  interface Request {
    signedIn?: SignedIn;
  }
}

// Signing out or blocking someone empties their entry at once, see forgetSession.
const sessions = new Cache(30, 5000);
export const forgetSession = (sessionId: string) => sessions.delete(sessionId);

/** Checks the token and that its session was not ended meanwhile. */
export async function signedInUser(token: string, audience: Audience): Promise<SignedIn & { expiresAt: number }> {
  const { userId, sessionId, expiresAt } = readAccessToken(token, audience);
  const user = await sessions.get(sessionId, () =>
    db.one<SignedIn>(
      `SELECT u.id, u.email, u.name, u.role, s.id AS session_id
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.user_id = $2 AND s.audience = $3
          AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`,
      [sessionId, userId, audience],
    ),
  );
  if (!user) throw unauthorized("SESSION_ENDED", "Your session has ended. Please sign in again.");
  if (audience === "admin" && user.role === "customer") throw forbidden();
  return { ...user, expiresAt };
}

export function authenticate(access: Access): RequestHandler {
  return async (req, _res, next) => {
    if (access === "public") return next();
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) {
      if (access === "optional") return next();
      throw unauthorized();
    }
    const forStaff = access === "staff" || access === "admin";
    req.signedIn = await signedInUser(token, forStaff ? "admin" : "store");
    if (access === "admin" && req.signedIn.role !== "admin") throw forbidden("Only admins can do this.");
    next();
  };
}

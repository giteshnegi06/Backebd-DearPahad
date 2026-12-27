import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { unauthorized } from "./errors.js";

export type Audience = "store" | "admin";
export type AccessClaims = { userId: string; sessionId: string; expiresAt: number };

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const randomToken = () => randomBytes(32).toString("base64url");
export const sameText = (a: string, b: string) => {
  const [x, y] = [Buffer.from(sha256(a)), Buffer.from(sha256(b))];
  return timingSafeEqual(x, y);
};

export const accessTokenSeconds = Math.round(env.ACCESS_TOKEN_DAYS * 86_400);

export const signAccessToken = (userId: string, sessionId: string, audience: Audience) =>
  jwt.sign({ sid: sessionId }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: userId,
    audience,
    issuer: "dearpahad",
    expiresIn: accessTokenSeconds,
  });

export function readAccessToken(token: string, audience: Audience): AccessClaims {
  try {
    const claims = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ["HS256"],
      audience,
      issuer: "dearpahad",
    }) as jwt.JwtPayload;
    return { userId: claims.sub!, sessionId: claims.sid, expiresAt: claims.exp! * 1000 };
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError)
      throw unauthorized("TOKEN_EXPIRED", "Your access token has expired. Refresh it.");
    throw unauthorized("INVALID_TOKEN", "The access token is not valid.");
  }
}

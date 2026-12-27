import type { Request } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { isTest } from "../config/env.js";
import { tooMany } from "../lib/errors.js";

const minute = 60_000;
const ipOf = (req: Request) => ipKeyGenerator(req.ip ?? "");

function limiter(windowMs: number, limit: number, message: string, key = ipOf, onlyFailures = false) {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator: key,
    skipSuccessfulRequests: onlyFailures,
    // The tests send everything from one address and switch the limits on where they check them.
    skip: (req) => isTest && !req.headers["x-test-limits"],
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, _res, next) => next(tooMany(message)),
  });
}

/** Whole API. */
export const generalLimit = limiter(minute, 300, "Too many requests. Please wait a minute.");
/** Sign-up, codes, password reset. */
export const authLimit = limiter(15 * minute, 30, "Too many attempts. Please try again in 15 minutes.");
/** Wrong passwords for one account, from anywhere. Unknown accounts are counted the same way. */
export const loginLimit = limiter(
  15 * minute,
  10,
  "Too many wrong passwords. Please try again in 15 minutes.",
  (req) => `login:${String(req.body?.login ?? req.body?.email ?? "").trim().toLowerCase().slice(0, 254)}`,
  true,
);
/** Codes for one mobile number or email address, so nobody can flood a stranger with messages. */
export const codeLimit = limiter(
  15 * minute,
  6,
  "Too many codes. Please try again in 15 minutes.",
  ({ body }) =>
    body?.phone
      ? `code:${String(body.phone).replace(/\D/g, "").slice(-10)}`
      : `code:${String(body?.email ?? "").trim().toLowerCase().slice(0, 254)}`,
);
export const orderLimit = limiter(10 * minute, 20, "Too many orders in a short time. Please wait a few minutes.");
/** Order tracking needs no sign-in, so guessing must be slow. */
export const trackLimit = limiter(10 * minute, 20, "Too many searches. Please wait a few minutes.");
export const uploadLimit = limiter(10 * minute, 60, "Too many uploads. Please wait a few minutes.");

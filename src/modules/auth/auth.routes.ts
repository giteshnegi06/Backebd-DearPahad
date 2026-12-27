import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/pool.js";
import { passwordSchema } from "../../lib/password.js";
import { route } from "../../lib/route.js";
import { done, email, message, phone, text, time, uuid } from "../../lib/schemas.js";
import type { Audience } from "../../lib/tokens.js";
import { type Access, forgetSession } from "../../middleware/auth.js";
import { authLimit, codeLimit, loginLimit } from "../../middleware/rateLimits.js";
import * as auth from "./auth.service.js";

export const profile = z.object({
  id: uuid,
  name: z.string().describe("Empty after the first sign-in with a code: ask for it and send it to PATCH /account"),
  email: z.string().nullable().describe("Always confirmed by a code"),
  phone: z.string().nullable(),
  phoneVerified: z.boolean(),
  username: z.string().nullable().describe("Staff only"),
  role: z.enum(["customer", "staff", "admin"]),
  createdAt: time,
});
const signedIn = z.object({
  user: profile,
  accessToken: z.string().describe("Send it as Authorization: Bearer …"),
  expiresIn: z.number().describe("Seconds until it expires (1 day)"),
});
export const codeSent = z.object({
  verificationId: uuid.describe("Send it back together with the code"),
  otpLength: z.number(),
  expiresInSeconds: z.number(),
  resendInSeconds: z.number(),
  testCode: z.string().optional().describe("The code itself, only while no real service sends it"),
});
export const otp = z.string().trim().regex(/^\d{4,6}$/, "Enter the code we sent you").meta({ example: "1234" });

/** Exactly one of email and phone. */
export const contact = z
  .object({ email: email.optional(), phone: phone.optional() })
  .refine((sent) => Boolean(sent.email) !== Boolean(sent.phone), "Send either a mobile number or an email address")
  .transform((sent) => ({ email: sent.email ?? null, phone: sent.phone ?? null }) as auth.Contact);
export const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._-]{2,29}$/, "Use 3 to 30 small letters, numbers, dots, dashes or underscores")
  .meta({ example: "rohit" });

/** What shop and admin panel share. */
function sharedRoutes(router: Router, base: string, tag: string, audience: Audience, access: Access) {
  route(router, base, {
    method: "post",
    path: "/login",
    tag,
    summary: "Sign in with a password",
    description: "Returns the access token and sets the refresh token (7 days) as an httpOnly cookie.",
    access: "public",
    before: [loginLimit],
    body:
      audience === "admin"
        ? z.object({ login: text(254).toLowerCase().describe("Username or email"), password: z.string().min(1).max(128) })
        : z.object({ login: email.describe("Email address"), password: z.string().min(1).max(128) }),
    response: signedIn,
    handler: ({ body, req, res }) => auth.login(body.login, body.password, audience, req, res),
  });
  route(router, base, {
    method: "post",
    path: "/refresh",
    tag,
    summary: "Get a new access token",
    description:
      "Uses the refresh cookie and replaces it. Call it when the app starts and when a request fails with TOKEN_EXPIRED. Send the request with credentials.",
    access: "public",
    response: signedIn,
    handler: ({ req, res }) => auth.refresh(audience, req, res),
  });
  route(router, base, {
    method: "post",
    path: "/logout",
    tag,
    summary: "Sign out on this device",
    access: "public",
    response: message,
    handler: async ({ req, res }) => {
      await auth.logout(audience, req, res);
      return done("You are signed out.");
    },
  });
  route(router, base, {
    method: "get",
    path: "/me",
    tag,
    summary: "Who is signed in",
    access,
    response: profile,
    handler: ({ req }) => db.one(`SELECT ${auth.profileColumns} FROM users WHERE id = $1`, [req.signedIn!.id]),
  });
  route(router, base, {
    method: "post",
    path: "/change-password",
    tag,
    summary: "Change the password",
    description: "Signs out all other devices.",
    access,
    before: [authLimit],
    body: z.object({ currentPassword: z.string().min(1).max(128), newPassword: passwordSchema }),
    response: message,
    handler: async ({ body, req }) => {
      const { id, sessionId } = req.signedIn!;
      await auth.changePassword(id, sessionId, body.currentPassword, body.newPassword);
      return done("Your password was changed.");
    },
  });
}

const base = "/auth";
const tag = "1. Sign-up & sign-in";
export const authRoutes = Router();

route(authRoutes, base, {
  method: "post",
  path: "/code",
  tag,
  summary: "Sign in or sign up, step 1: send a code",
  description:
    "What the website uses. Send a mobile number or an email address. The answer is the same whether or not an account exists. In development the code is 1234.",
  access: "public",
  before: [authLimit, codeLimit],
  body: contact,
  response: codeSent,
  status: 201,
  handler: ({ body }) => auth.startLogin(body),
});
route(authRoutes, base, {
  method: "post",
  path: "/code/verify",
  tag,
  summary: "Sign in or sign up, step 2: confirm the code",
  description: "Signs in, and creates the account the first time. If user.name is empty, ask for the name next.",
  access: "public",
  before: [authLimit],
  body: z.object({ verificationId: uuid, otp }),
  response: signedIn,
  handler: ({ body, req, res }) => auth.verifyLogin(body.verificationId, body.otp, req, res),
});
route(authRoutes, base, {
  method: "post",
  path: "/signup",
  tag,
  summary: "With a password, step 1: sign up",
  description: "Sends a code by email. The account is created when the code is confirmed. In development the code is 1234.",
  access: "public",
  before: [authLimit],
  body: z.object({ name: text(80, 2), email, phone: phone.nullish(), password: passwordSchema }),
  response: codeSent,
  status: 201,
  handler: ({ body }) => auth.signup({ ...body, phone: body.phone ?? null }),
});
route(authRoutes, base, {
  method: "post",
  path: "/verify-email",
  tag,
  summary: "With a password, step 2: confirm the code",
  description: "Creates the account and signs in.",
  access: "public",
  before: [authLimit],
  body: z.object({ verificationId: uuid, otp }),
  response: signedIn,
  status: 201,
  handler: ({ body, req, res }) => auth.verifySignup(body.verificationId, body.otp, req, res),
});
route(authRoutes, base, {
  method: "post",
  path: "/resend-otp",
  tag,
  summary: "Send a new code",
  description: "For every kind of code. Possible every 30 seconds, three times.",
  access: "public",
  before: [authLimit],
  body: z.object({ verificationId: uuid }),
  response: codeSent,
  handler: ({ body }) => auth.resendCode(body.verificationId),
});
sharedRoutes(authRoutes, base, tag, "store", "customer");
route(authRoutes, base, {
  method: "post",
  path: "/forgot-password",
  tag,
  summary: "Forgot password, step 1: send a code",
  description: "The answer is the same whether or not the account exists.",
  access: "public",
  before: [authLimit],
  body: z.object({ email }),
  response: codeSent,
  handler: ({ body }) => auth.forgotPassword(body.email),
});
route(authRoutes, base, {
  method: "post",
  path: "/reset-password",
  tag,
  summary: "Forgot password, step 2: set a new one",
  description: "Signs out all devices.",
  access: "public",
  before: [authLimit],
  body: z.object({ verificationId: uuid, otp, newPassword: passwordSchema }),
  response: message,
  handler: async ({ body }) => {
    await auth.resetPassword(body.verificationId, body.otp, body.newPassword);
    return done("Your password was changed. Please sign in.");
  },
});

export const adminAuthRoutes = Router();
sharedRoutes(adminAuthRoutes, "/admin/auth", "Admin: sign-in", "admin", "staff");
route(adminAuthRoutes, "/admin/auth", {
  method: "put",
  path: "/me",
  tag: "Admin: sign-in",
  summary: "Change my name, username and email",
  description: "Needs the current password. Username and email both work for signing in.",
  access: "staff",
  before: [authLimit],
  body: z.object({ name: text(80, 2), username: username.nullable(), email, currentPassword: z.string().min(1).max(128) }),
  response: profile,
  handler: async ({ body, req }) => {
    const user = await auth.changeOwnAccount(req, body);
    forgetSession(req.signedIn!.sessionId);
    return user;
  },
});

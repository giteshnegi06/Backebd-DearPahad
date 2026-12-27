import "dotenv/config";
import { z } from "zod";

const list = z
  .string()
  .transform((text) => text.split(",").map((item) => item.trim().replace(/\/$/, "")).filter(Boolean));
const address = z.string().transform((text) => text.trim().replace(/\/+$/, ""));
const flag = z.enum(["true", "false"]).transform((value) => value === "true");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1),
  DB_POOL_MAX: z.coerce.number().default(10),

  /** Public address of this API, used for links to uploaded pictures. */
  API_URL: address.default("http://localhost:4000"),
  /** Public address of the shop, used in emails, the sitemap and structured data. */
  STORE_URL: address.default("http://localhost:3000"),
  STORE_ORIGINS: list.default(["http://localhost:3000"]),
  ADMIN_ORIGINS: list.default(["http://localhost:4100"]),
  /** Number of proxies in front of the API (Vercel, Render, Railway, Nginx: 1). Needed for correct visitor IPs. */
  TRUST_PROXY: z.coerce.number().default(process.env.VERCEL ? 1 : 0),

  JWT_SECRET: z.string().min(32),
  ACCESS_TOKEN_DAYS: z.coerce.number().default(1),
  REFRESH_TOKEN_DAYS: z.coerce.number().default(7),
  /** "none" only if shop and API live on different domains. */
  COOKIE_SAME_SITE: z.enum(["lax", "strict", "none"]).default("lax"),

  /** Codes by email. "default": every code is DEFAULT_OTP, for development only. "brevo": random codes. */
  OTP_MODE: z.enum(["default", "brevo"]).default("default"),
  /** Codes by SMS. "off": customers sign in by email only. A real service is added in lib/sms.ts. */
  SMS_MODE: z.enum(["default", "off"]).default("default"),
  DEFAULT_OTP: z.string().default("1234"),
  BREVO_API_KEY: z.string().default(""),
  EMAIL_FROM: z.string().default(""),
  EMAIL_FROM_NAME: z.string().default("Dear Pahad"),

  ENABLE_DOCS: flag.default(true),
  LOG_LEVEL: z.string().default("info"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid settings in .env:\n" + z.prettifyError(parsed.error));
  process.exit(1);
}
export const env = parsed.data;
export const isProduction = env.NODE_ENV === "production";
export const isTest = env.NODE_ENV === "test";
/** Emails can really be sent. */
export const emailEnabled = Boolean(env.BREVO_API_KEY && env.EMAIL_FROM);

if (env.OTP_MODE === "brevo" && !emailEnabled) {
  console.error("OTP_MODE=brevo needs BREVO_API_KEY and EMAIL_FROM.");
  process.exit(1);
}
// With a known code anyone could take over any customer account.
if (isProduction && (env.OTP_MODE === "default" || env.SMS_MODE === "default")) {
  console.error("OTP_MODE=default and SMS_MODE=default are not allowed in production. Set OTP_MODE=brevo with the Brevo keys, and SMS_MODE=off until an SMS service is connected.");
  process.exit(1);
}

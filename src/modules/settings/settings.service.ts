import { z } from "zod";
import { type Db, db } from "../../db/pool.js";
import { Cache, shopSeconds } from "../../lib/cache.js";
import { announceShopChange } from "../../realtime/shop.js";
import { email, phone, rupees, text } from "../../lib/schemas.js";

const days = z.number().int().min(0).max(60);

/** Amounts in rupees. The defaults are what the shop's policy pages promise. */
export const settingsSchema = z.object({
  freeShippingFrom: rupees.default(1999).describe("Orders from this amount ship free"),
  shippingFee: rupees.default(99).describe("Delivery charge below that amount"),
  codEnabled: z.boolean().default(true),
  onlinePaymentsEnabled: z.boolean().default(false).describe("Accept UPI, card and NetBanking orders"),
  paymentHoldMinutes: z
    .number()
    .int()
    .min(5)
    .max(10_080)
    .default(60)
    .describe("Unpaid online orders are cancelled after this time and their stock is released"),
  guestCheckout: z.boolean().default(false).describe("Accept orders without an account"),
  dispatchDays: days.default(3),
  deliveryDaysMin: days.default(4),
  deliveryDaysMax: days.default(7),
  remoteDeliveryDaysMin: days.default(7),
  remoteDeliveryDaysMax: days.default(10),
  reportHours: z.number().int().min(1).max(720).default(48).describe("Time to report a problem after delivery"),
  customerCare: z
    .object({
      businessName: text(120),
      address: text(400),
      email,
      phone,
      grievanceOfficer: text(120),
    })
    .nullable()
    .default(null),
});
export type Settings = z.output<typeof settingsSchema>;

const cache = new Cache(shopSeconds, 1, true);

export const getSettings = () =>
  cache.get("settings", async () =>
    settingsSchema.parse((await db.one<{ data: object }>("SELECT data FROM settings"))?.data ?? {}),
  );
export function forgetSettings() {
  cache.clear();
  announceShopChange();
}

export async function saveSettings(tx: Db, changes: Partial<Settings>) {
  const row = await tx.one<{ data: object }>("SELECT data FROM settings FOR UPDATE");
  const next = settingsSchema.parse({ ...row?.data, ...changes });
  await tx.rows("UPDATE settings SET data = $1", [JSON.stringify(next)]);
  return next;
}

// ── Delivery by PIN code ──
export const deliveryRuleSchema = z.object({
  prefix: z
    .string()
    .regex(/^[1-9]\d{0,5}$/, "Use the first 1 to 6 digits of the PIN codes")
    .meta({ example: "2464" }),
  label: text(80).meta({ example: "Chamoli" }),
  isServiceable: z.boolean().default(true),
  isRemote: z.boolean().default(false),
  codAllowed: z.boolean().default(true),
});
export type DeliveryRule = z.output<typeof deliveryRuleSchema>;

const ruleCache = new Cache(shopSeconds, 1, true);
export const forgetDeliveryRules = () => ruleCache.clear();
export const deliveryRules = () =>
  ruleCache.get("rules", () =>
    db.rows<DeliveryRule>(
      "SELECT prefix, label, is_serviceable, is_remote, cod_allowed FROM delivery_rules ORDER BY prefix",
    ),
  );

/** The rule with the longest matching prefix wins. */
export async function deliveryFor(pin: string) {
  const [rules, settings] = await Promise.all([deliveryRules(), getSettings()]);
  const rule = rules
    .filter(({ prefix }) => pin.startsWith(prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  const isRemote = rule?.isRemote ?? false;
  return {
    pincode: pin,
    isServiceable: rule?.isServiceable ?? true,
    isRemote,
    codAvailable: settings.codEnabled && (rule?.codAllowed ?? true),
    dispatchDays: settings.dispatchDays,
    deliveryDaysMin: isRemote ? settings.remoteDeliveryDaysMin : settings.deliveryDaysMin,
    deliveryDaysMax: isRemote ? settings.remoteDeliveryDaysMax : settings.deliveryDaysMax,
  };
}

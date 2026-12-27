import { randomBytes } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { db, transaction } from "../../db/pool.js";
import { audit } from "../../lib/audit.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { change } from "../../lib/events.js";
import { imageUrl, likeText, toRupees } from "../../lib/format.js";
import { hashPassword } from "../../lib/password.js";
import { pageOf, route } from "../../lib/route.js";
import { done, email, idParams, message, optionalText, pageQuery, phone, text } from "../../lib/schemas.js";
import { endAllSessions } from "../auth/auth.service.js";
import { statusTitles } from "../orders/orders.view.js";
import {
  deliveryRuleSchema,
  deliveryRules,
  forgetDeliveryRules,
  forgetSettings,
  getSettings,
  saveSettings,
  settingsSchema,
} from "../settings/settings.service.js";

export const adminShopRoutes = Router();
const base = "/admin";

// ── Overview ──
const sold = "o.status NOT IN ('pending_payment','cancelled','returned')";
route(adminShopRoutes, base, {
  method: "get",
  path: "/dashboard",
  tag: "Admin: overview",
  summary: "Numbers for the start page",
  description: "Sales leave out unpaid, cancelled and returned orders. Days follow Indian time.",
  access: "staff",
  query: z.object({ days: z.coerce.number().int().min(7).max(90).default(30) }),
  handler: async ({ query }) => {
    const [orders, stock, returns, days, top, recent] = await Promise.all([
      db.one(
        `SELECT count(*) FILTER (WHERE status = 'pending_payment') AS payment,
                count(*) FILTER (WHERE status = 'confirmed' AND NOT w.waiting) AS pack,
                count(*) FILTER (WHERE status = 'confirmed' AND w.waiting) AS waiting,
                count(*) FILTER (WHERE status = 'packed') AS ship,
                count(*) FILTER (WHERE status IN ('on_the_way','out_for_delivery')) AS transit,
                count(*) FILTER (WHERE payment_status = 'refund_due') AS refund
           FROM orders o CROSS JOIN LATERAL (SELECT EXISTS
                (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.allocated < oi.quantity) AS waiting) w
          WHERE status IN ('pending_payment','confirmed','packed','on_the_way','out_for_delivery') OR payment_status = 'refund_due'`,
      ),
      db.one(
        `SELECT count(*) FILTER (WHERE i.on_hand - i.reserved > 0 AND i.on_hand - i.reserved <= i.low_stock_threshold) AS low,
                count(*) FILTER (WHERE i.on_hand - i.reserved = 0) AS out,
                coalesce(sum(i.waiting), 0) AS waiting_packs, coalesce(sum(i.on_hand::bigint * v.price_paise), 0) AS value_paise
           FROM inventory i JOIN variants v ON v.id = i.variant_id JOIN products p ON p.id = v.product_id
          WHERE v.is_active AND p.status <> 'archived'`,
      ),
      db.one("SELECT count(*) AS open FROM return_requests WHERE status = 'requested'"),
      db.rows<{ day: string; orders: number; paise: number }>(
        `WITH today AS (SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date AS day)
         SELECT d::date AS day, count(o.id) AS orders, coalesce(sum(o.total_paise), 0) AS paise
           FROM today, generate_series(today.day - ($1::int - 1), today.day, interval '1 day') d
           LEFT JOIN orders o ON ${sold} AND o.created_at >= d::timestamp AT TIME ZONE 'Asia/Kolkata'
                AND o.created_at < (d + interval '1 day')::timestamp AT TIME ZONE 'Asia/Kolkata'
          GROUP BY 1 ORDER BY 1`,
        [query.days],
      ),
      db.rows(
        `SELECT oi.product_name AS name, oi.variant_label AS size, sum(oi.quantity) AS packs,
                sum(oi.quantity::bigint * oi.unit_price_paise) AS paise
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE ${sold} AND o.replacement_for IS NULL AND o.created_at > now() - make_interval(days => $1)
          GROUP BY 1, 2 ORDER BY packs DESC, paise DESC LIMIT 5`,
        [query.days],
      ),
      db.rows(
        "SELECT id, number, ship_name AS customer, status, total_paise, created_at FROM orders ORDER BY created_at DESC LIMIT 6",
      ),
    ]);
    const { valuePaise, ...stockCounts } = stock!;
    const total = (from: number) => {
      const part = days.slice(-from);
      return {
        orders: part.reduce((sum, day) => sum + day.orders, 0),
        revenue: toRupees(part.reduce((sum, day) => sum + day.paise, 0)),
      };
    };
    return {
      orders,
      stock: { ...stockCounts, value: toRupees(valuePaise) },
      openReturns: returns!.open,
      sales: {
        today: total(1),
        week: total(7),
        period: total(query.days),
        days: days.map(({ day, orders: count, paise }) => ({ day, orders: count, revenue: toRupees(paise) })),
      },
      topProducts: top.map(({ paise, ...item }) => ({ ...item, revenue: toRupees(paise) })),
      recentOrders: recent.map(({ totalPaise, ...order }) => ({
        ...order,
        total: toRupees(totalPaise),
        statusTitle: statusTitles[order.status as keyof typeof statusTitles],
      })),
    };
  },
});
route(adminShopRoutes, base, {
  method: "get",
  path: "/search",
  tag: "Admin: overview",
  summary: "Search orders, products and customers at once",
  access: "staff",
  query: z.object({ q: z.string().trim().min(2, "Enter at least 2 characters").max(100) }),
  handler: async ({ query }) => {
    const like = likeText(query.q);
    const [orders, products, customers] = await Promise.all([
      db.rows(
        `SELECT id, number, ship_name AS customer, status FROM orders o
          WHERE (o.number || ' ' || o.ship_name || ' ' || o.ship_phone || ' ' || o.email::text || ' ' || coalesce(o.tracking_number,'')) ILIKE $1
          ORDER BY created_at DESC LIMIT 6`,
        [like],
      ),
      db.rows(
        `SELECT p.id, p.name, p.image, p.status, string_agg(v.sku::text, ', ' ORDER BY v.position) AS skus
           FROM products p LEFT JOIN variants v ON v.product_id = p.id AND v.is_active
          WHERE p.name ILIKE $1 OR p.local_name ILIKE $1 OR p.search_keywords ILIKE $1 OR word_similarity($1, p.name) >= 0.5
             OR EXISTS (SELECT 1 FROM variants x WHERE x.product_id = p.id AND x.sku::text ILIKE $1)
          GROUP BY p.id ORDER BY p.name LIMIT 6`,
        [like],
      ),
      db.rows(
        `SELECT id, name, email, phone FROM users
          WHERE role = 'customer' AND (name || ' ' || coalesce(email::text,'') || ' ' || coalesce(phone,'')) ILIKE $1 ORDER BY name LIMIT 6`,
        [like],
      ),
    ]);
    return {
      orders: orders.map((o) => ({ ...o, statusTitle: statusTitles[o.status as keyof typeof statusTitles] })),
      products: products.map((p) => ({ ...p, image: imageUrl(p.image) })),
      customers,
    };
  },
});

// ── Customers ──
const customerTag = "Admin: customers";
route(adminShopRoutes, base, {
  method: "get",
  path: "/customers",
  tag: customerTag,
  summary: "List and search customers",
  access: "staff",
  query: pageQuery.extend({ q: z.string().trim().max(100).optional(), status: z.enum(["active", "blocked"]).optional() }),
  paged: true,
  handler: async ({ query }) => {
    const where = `u.role = 'customer' AND ($1::text IS NULL OR (u.name || ' ' || coalesce(u.email::text,'') || ' ' || coalesce(u.phone,'')) ILIKE $1)
      AND ($2::text IS NULL OR u.status = $2)`;
    const params = [query.q ? likeText(query.q) : null, query.status ?? null];
    const [items, count] = await Promise.all([
      db.rows(
        `SELECT u.id, u.name, u.email, u.phone, u.status, u.created_at, x.orders, x.paise, x.last_order_at
           FROM users u CROSS JOIN LATERAL (SELECT count(*) AS orders, coalesce(sum(o.total_paise) FILTER (WHERE ${sold}), 0) AS paise,
                max(o.created_at) AS last_order_at FROM orders o WHERE o.user_id = u.id) x
          WHERE ${where} ORDER BY u.created_at DESC LIMIT $3 OFFSET $4`,
        [...params, query.limit, (query.page - 1) * query.limit],
      ),
      db.one<{ count: number }>(`SELECT count(*) FROM users u WHERE ${where}`, params),
    ]);
    return pageOf(items.map(({ paise, ...item }) => ({ ...item, spent: toRupees(paise) })), count!.count, query);
  },
});
route(adminShopRoutes, base, {
  method: "get",
  path: "/customers/:id",
  tag: customerTag,
  summary: "One customer with addresses and orders",
  access: "staff",
  params: idParams,
  handler: async ({ params }) => {
    const [customer, addresses, orders] = await Promise.all([
      db.one("SELECT id, name, email, phone, phone_verified_at IS NOT NULL AS phone_verified, status, created_at, last_login_at FROM users WHERE id = $1 AND role = 'customer'", [params.id]),
      db.rows("SELECT id, label, name, phone, line1, line2, landmark, city, state, pincode, is_default FROM addresses WHERE user_id = $1 ORDER BY is_default DESC", [params.id]),
      db.rows("SELECT id, number, status, payment_status, total_paise, created_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100", [params.id]),
    ]);
    if (!customer) throw notFound("This customer");
    return {
      ...customer,
      addresses,
      orders: orders.map(({ totalPaise, ...order }) => ({
        ...order,
        total: toRupees(totalPaise),
        statusTitle: statusTitles[order.status as keyof typeof statusTitles],
      })),
    };
  },
});
route(adminShopRoutes, base, {
  method: "patch",
  path: "/customers/:id/status",
  tag: customerTag,
  summary: "Block or unblock a customer",
  description: "Blocking signs the customer out everywhere at once.",
  access: "staff",
  params: idParams,
  body: z.object({ status: z.enum(["active", "blocked"]) }),
  response: message,
  handler: async ({ params, body, req }) => {
    await transaction(async (tx) => {
      const row = await tx.one("UPDATE users SET status = $2 WHERE id = $1 AND role = 'customer' RETURNING id", [params.id, body.status]);
      if (!row) throw notFound("This customer");
      await audit(tx, req, body.status, "customer", params.id);
    });
    if (body.status === "blocked") await endAllSessions(params.id);
    return done(body.status === "blocked" ? "The customer is blocked." : "The customer can sign in again.");
  },
});
route(adminShopRoutes, base, {
  method: "post",
  path: "/notifications/broadcast",
  tag: "Admin: notifications",
  summary: "Send a message to all customers",
  access: "admin",
  body: z.object({
    title: text(80, 3),
    body: text(400, 3),
    link: optionalText(300).refine((link) => !link || /^\/(?!\/)/.test(link), "Use a page of the shop, such as /shop"),
  }),
  handler: async ({ body, req }) => {
    const people = await db.rows<{ id: string }>("SELECT id FROM users WHERE role = 'customer' AND status = 'active'");
    await change(async (tx, events) => {
      for (const { id } of people) events.notifyUser(id, { type: "announcement", ...body, link: body.link ?? undefined });
      await audit(tx, req, "broadcast", "notification", null, { ...body, people: people.length });
    });
    return { sentTo: people.length };
  },
});

// ── Staff ──
const staffTag = "Admin: staff & settings";
const newPassword = () => `${randomBytes(9).toString("base64url")}7a`;
const readStaff = () =>
  db.rows("SELECT id, name, username, email, phone, role, status, last_login_at, created_at FROM users WHERE role IN ('staff','admin') ORDER BY created_at");
route(adminShopRoutes, base, {
  method: "get",
  path: "/staff",
  tag: staffTag,
  summary: "Everyone who can use the admin panel",
  access: "admin",
  handler: readStaff,
});
route(adminShopRoutes, base, {
  method: "post",
  path: "/staff",
  tag: staffTag,
  summary: "Add a staff member",
  description: "The answer holds a first password. It is shown only once.",
  access: "admin",
  body: z.object({ name: text(80, 2), email, phone: phone.nullish(), role: z.enum(["staff", "admin"]) }),
  status: 201,
  handler: async ({ body, req }) => {
    const password = newPassword();
    const hash = await hashPassword(password);
    await transaction(async (tx) => {
      // An existing customer account is never turned into a staff account.
      const row = await tx.one<{ id: string }>(
        "INSERT INTO users (name, email, phone, role, password_hash) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING RETURNING id",
        [body.name, body.email, body.phone ?? null, body.role, hash],
      );
      if (!row) throw conflict("EMAIL_IN_USE", "An account with this email already exists.");
      await audit(tx, req, "create", "staff", row.id, { email: body.email, role: body.role });
    });
    return { staff: await readStaff(), password };
  },
});
route(adminShopRoutes, base, {
  method: "patch",
  path: "/staff/:id",
  tag: staffTag,
  summary: "Change role, block, or make a new password",
  access: "admin",
  params: idParams,
  body: z.object({
    role: z.enum(["staff", "admin"]).optional(),
    status: z.enum(["active", "blocked"]).optional(),
    resetPassword: z.boolean().default(false),
  }),
  handler: async ({ params, body, req, user }) => {
    if (params.id === user.id) throw badRequest("OWN_ACCOUNT", "You cannot change your own access. Ask another admin.");
    const password = body.resetPassword ? newPassword() : null;
    const hash = password && (await hashPassword(password));
    await transaction(async (tx) => {
      const row = await tx.one(
        `UPDATE users SET role = coalesce($2, role), status = coalesce($3, status), password_hash = coalesce($4, password_hash)
          WHERE id = $1 AND role IN ('staff','admin') RETURNING id`,
        [params.id, body.role ?? null, body.status ?? null, hash],
      );
      if (!row) throw notFound("This staff member");
      await audit(tx, req, "update", "staff", params.id, body);
    });
    await endAllSessions(params.id);
    return { staff: await readStaff(), password };
  },
});

// ── Settings ──
route(adminShopRoutes, base, {
  method: "get",
  path: "/settings",
  tag: staffTag,
  summary: "Shop settings",
  access: "staff",
  response: settingsSchema,
  handler: getSettings,
});
// Without defaults: a setting that is not sent must stay as it is.
const settingsChanges = z.object(
  Object.fromEntries(
    Object.entries(settingsSchema.shape).map(([key, field]) => [key, (field as z.ZodDefault<z.ZodType>).unwrap().optional()]),
  ),
) as unknown as z.ZodType<Partial<z.output<typeof settingsSchema>>>;
route(adminShopRoutes, base, {
  method: "patch",
  path: "/settings",
  tag: staffTag,
  summary: "Change shop settings",
  access: "admin",
  body: settingsChanges,
  response: settingsSchema,
  handler: async ({ body, req }) => {
    const next = await transaction(async (tx) => {
      const saved = await saveSettings(tx, body);
      if (saved.deliveryDaysMin > saved.deliveryDaysMax || saved.remoteDeliveryDaysMin > saved.remoteDeliveryDaysMax)
        throw badRequest("WRONG_RANGE", "The shortest delivery time is longer than the longest.");
      await audit(tx, req, "update", "settings", null, body);
      return saved;
    });
    forgetSettings();
    return next;
  },
});
route(adminShopRoutes, base, {
  method: "get",
  path: "/delivery-rules",
  tag: staffTag,
  summary: "Delivery rules by PIN code",
  access: "staff",
  response: z.array(deliveryRuleSchema),
  handler: deliveryRules,
});
route(adminShopRoutes, base, {
  method: "put",
  path: "/delivery-rules",
  tag: staffTag,
  summary: "Add or change a delivery rule",
  description: "The longest matching start of the PIN code decides: 246401 beats 2464, which beats 24.",
  access: "admin",
  body: deliveryRuleSchema,
  response: z.array(deliveryRuleSchema),
  handler: async ({ body, req }) => {
    await transaction(async (tx) => {
      await tx.rows(
        `INSERT INTO delivery_rules (prefix, label, is_serviceable, is_remote, cod_allowed) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (prefix) DO UPDATE SET label = excluded.label, is_serviceable = excluded.is_serviceable,
            is_remote = excluded.is_remote, cod_allowed = excluded.cod_allowed`,
        [body.prefix, body.label, body.isServiceable, body.isRemote, body.codAllowed],
      );
      await audit(tx, req, "update", "delivery_rule", body.prefix, body);
    });
    forgetDeliveryRules();
    return deliveryRules();
  },
});
route(adminShopRoutes, base, {
  method: "delete",
  path: "/delivery-rules/:prefix",
  tag: staffTag,
  summary: "Delete a delivery rule",
  access: "admin",
  params: z.object({ prefix: z.string().regex(/^\d{1,6}$/) }),
  response: z.array(deliveryRuleSchema),
  handler: async ({ params, req }) => {
    await transaction(async (tx) => {
      await tx.rows("DELETE FROM delivery_rules WHERE prefix = $1", [params.prefix]);
      await audit(tx, req, "delete", "delivery_rule", params.prefix);
    });
    forgetDeliveryRules();
    return deliveryRules();
  },
});
route(adminShopRoutes, base, {
  method: "get",
  path: "/audit-log",
  tag: staffTag,
  summary: "Who changed what",
  access: "admin",
  query: pageQuery,
  paged: true,
  handler: async ({ query }) => {
    const [items, count] = await Promise.all([
      db.rows(
        `SELECT a.id, a.action, a.entity, a.entity_id, a.details, a.ip, a.created_at, u.name AS actor
           FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.created_at DESC, a.id DESC LIMIT $1 OFFSET $2`,
        [query.limit, (query.page - 1) * query.limit],
      ),
      db.one<{ count: number }>("SELECT count(*) FROM audit_logs"),
    ]);
    return pageOf(items, count!.count, query);
  },
});

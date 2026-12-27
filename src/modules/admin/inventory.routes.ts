import { Router } from "express";
import { z } from "zod";
import { db, transaction } from "../../db/pool.js";
import { audit } from "../../lib/audit.js";
import { notFound } from "../../lib/errors.js";
import { change } from "../../lib/events.js";
import { imageUrl, indianToday, likeText, toCsv, toRupees } from "../../lib/format.js";
import { pageOf, route } from "../../lib/route.js";
import { done, message, optionalText, pageQuery, uuid } from "../../lib/schemas.js";
import { forgetCatalog } from "../catalog/catalog.service.js";
import { changeStock } from "../inventory/inventory.service.js";
import { needsDate, needsDateError, stockSettings } from "./products.routes.js";

export const adminInventoryRoutes = Router();
const base = "/admin";
const tag = "Admin: inventory";

const views = {
  all: "true",
  low: "i.on_hand - i.reserved > 0 AND i.on_hand - i.reserved <= i.low_stock_threshold",
  out: "i.on_hand - i.reserved = 0",
  waiting: "i.waiting > 0",
  backorder: "i.sale_policy = 'backorder'",
  preorder: "i.sale_policy = 'preorder'",
};
const from = `FROM inventory i JOIN variants v ON v.id = i.variant_id JOIN products p ON p.id = v.product_id
  JOIN categories c ON c.id = p.category_id`;
const onlyCurrent = "((v.is_active AND p.status <> 'archived') OR i.on_hand > 0 OR i.waiting > 0)";
const columns = `v.id AS variant_id, p.id AS product_id, p.name, v.label AS size, v.sku, p.image, c.name AS category,
  p.status AS product_status, v.is_active, v.price_paise, i.on_hand, i.reserved, i.on_hand - i.reserved AS available,
  i.waiting, i.low_stock_threshold, i.sale_policy, i.oversell_limit, i.expected_date, i.updated_at`;
const search = "($1::text IS NULL OR p.name ILIKE $1 OR p.local_name ILIKE $1 OR v.sku::text ILIKE $1 OR p.search_keywords ILIKE $1 OR word_similarity($1, p.name) >= 0.5)";

route(adminInventoryRoutes, base, {
  method: "get",
  path: "/inventory",
  tag,
  summary: "Stock of every pack size",
  description:
    "available = onHand − reserved. waiting: packs sold as backorder or pre-order that have not arrived. counts: how many pack sizes each view holds.",
  access: "staff",
  query: pageQuery.extend({
    q: z.string().trim().max(100).optional(),
    view: z.enum(["all", "low", "out", "waiting", "backorder", "preorder"]).default("all"),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
  paged: true,
  handler: async ({ query }) => {
    const where = `WHERE ${onlyCurrent} AND ${search}`;
    const q = query.q ? likeText(query.q) : null;
    const [items, counts] = await Promise.all([
      db.rows(
        `SELECT ${columns} ${from} ${where} AND ${views[query.view]} ORDER BY p.position, p.name, v.position LIMIT $2 OFFSET $3`,
        [q, query.limit, (query.page - 1) * query.limit],
      ),
      db.one<Record<string, number>>(
        `SELECT ${Object.entries(views).map(([name, condition]) => `count(*) FILTER (WHERE ${condition}) AS "${name}"`).join(", ")} ${from} ${where}`,
        [q],
      ),
    ]);
    const page = pageOf(
      items.map(({ pricePaise, ...item }) => ({ ...item, image: imageUrl(item.image), price: toRupees(pricePaise) })),
      counts![query.view]!,
      query,
    );
    return { items: page.items, meta: { ...page.meta, counts } };
  },
});
route(adminInventoryRoutes, base, {
  method: "post",
  path: "/inventory/changes",
  tag,
  summary: "Receive, count or remove stock",
  description: `One or many pack sizes at once; either all changes are saved or none.

- **received**, **returned**: adds packs. Waiting orders get them first, the oldest order before the others.
- **damaged**, **expired**: removes packs.
- **correction**: sets the counted number.`,
  access: "staff",
  body: z.object({
    changes: z
      .array(
        z
          .object({
            variantId: uuid,
            type: z.enum(["received", "returned", "damaged", "expired", "correction"]),
            quantity: z.number().int().min(0).max(1_000_000),
            note: optionalText(300),
          })
          .refine(({ type, quantity }) => type === "correction" || quantity > 0, { message: "Enter at least 1", path: ["quantity"] }),
      )
      .min(1)
      .max(200)
      .refine((items) => new Set(items.map(({ variantId }) => variantId)).size === items.length, "A pack size appears twice"),
  }),
  response: message,
  handler: async ({ body, req, user }) => {
    await change(async (tx, events) => {
      await changeStock(tx, events, body.changes, user.id);
      await audit(tx, req, "stock", "inventory", body.changes.length === 1 ? body.changes[0]!.variantId : null, {
        changes: body.changes,
      });
    });
    return done("Stock was changed.");
  },
});
route(adminInventoryRoutes, base, {
  method: "put",
  path: "/inventory/:variantId/settings",
  tag,
  summary: "Set low stock warning, backorder or pre-order",
  access: "staff",
  params: z.object({ variantId: uuid }),
  body: stockSettings.refine(needsDate, needsDateError),
  response: message,
  handler: async ({ params, body, req }) => {
    await transaction(async (tx) => {
      const row = await tx.one(
        `UPDATE inventory SET low_stock_threshold=$2, sale_policy=$3, oversell_limit=$4, expected_date=$5 WHERE variant_id=$1 RETURNING variant_id`,
        [params.variantId, body.lowStockThreshold, body.salePolicy, body.oversellLimit, body.expectedDate],
      );
      if (!row) throw notFound("This pack size");
      // Customers who already wait see the new date too.
      await tx.rows(
        `UPDATE order_items oi SET expected_date = $2 FROM orders o
          WHERE o.id = oi.order_id AND oi.variant_id = $1 AND oi.allocated < oi.quantity AND o.status IN ('pending_payment','confirmed')`,
        [params.variantId, body.expectedDate],
      );
      await audit(tx, req, "settings", "inventory", params.variantId, body);
    });
    forgetCatalog();
    return done("Stock settings were saved.");
  },
});
route(adminInventoryRoutes, base, {
  method: "get",
  path: "/inventory/movements",
  tag,
  summary: "Stock history",
  access: "staff",
  query: pageQuery.extend({
    variantId: uuid.optional(),
    type: z.enum(["received", "sold", "returned", "damaged", "expired", "correction"]).optional(),
  }),
  paged: true,
  handler: async ({ query }) => {
    const where = "WHERE ($1::uuid IS NULL OR m.variant_id = $1) AND ($2::text IS NULL OR m.type = $2)";
    const params = [query.variantId ?? null, query.type ?? null];
    const [items, count] = await Promise.all([
      db.rows(
        `SELECT m.id, m.type, m.quantity, m.on_hand_after, m.note, m.created_at, p.name, v.label AS size, v.sku,
                o.id AS order_id, o.number AS order_number, u.name AS actor
           FROM stock_movements m JOIN variants v ON v.id = m.variant_id JOIN products p ON p.id = v.product_id
           LEFT JOIN orders o ON o.id = m.order_id LEFT JOIN users u ON u.id = m.actor_id
           ${where} ORDER BY m.created_at DESC, m.id DESC LIMIT $3 OFFSET $4`,
        [...params, query.limit, (query.page - 1) * query.limit],
      ),
      db.one<{ count: number }>(`SELECT count(*) FROM stock_movements m ${where}`, params),
    ]);
    return pageOf(items, count!.count, query);
  },
});
route(adminInventoryRoutes, base, {
  method: "get",
  path: "/inventory/export",
  tag,
  summary: "Stock list as CSV",
  access: "staff",
  handler: async ({ res }) => {
    const rows = await db.rows(`SELECT ${columns} ${from} WHERE ${onlyCurrent} ORDER BY p.position, p.name, v.position`);
    res
      .attachment(`stock-${indianToday()}.csv`)
      .type("text/csv")
      .send(
        toCsv(
          ["Product", "Size", "SKU", "Category", "Price (INR)", "On hand", "Reserved", "Available", "Waiting", "Low stock at", "Without stock", "Expected"],
          rows.map((r) => [r.name, r.size, r.sku, r.category, toRupees(r.pricePaise), r.onHand, r.reserved, r.available, r.waiting, r.lowStockThreshold, r.salePolicy, r.expectedDate]),
        ),
      );
  },
});
route(adminInventoryRoutes, base, {
  method: "get",
  path: "/inventory/:variantId/waiting",
  tag,
  summary: "Orders that wait for one pack size",
  description: "In the order in which new packs are given out.",
  access: "staff",
  params: z.object({ variantId: uuid }),
  handler: ({ params }) =>
    db.rows(
      `SELECT o.id, o.number, o.ship_name AS customer, oi.quantity, oi.quantity - oi.allocated AS waiting, oi.kind, oi.expected_date, o.created_at
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE oi.variant_id = $1 AND oi.allocated < oi.quantity AND o.status IN ('pending_payment','confirmed')
        ORDER BY o.created_at, oi.id LIMIT 200`,
      [params.variantId],
    ),
});

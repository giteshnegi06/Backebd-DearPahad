import { Router } from "express";
import { z } from "zod";
import { db, transaction } from "../../db/pool.js";
import { audit } from "../../lib/audit.js";
import { notFound } from "../../lib/errors.js";
import { change } from "../../lib/events.js";
import { indianToday, likeText, toCsv, toRupees } from "../../lib/format.js";
import { pageOf, route } from "../../lib/route.js";
import { date, idParams, optionalText, pageQuery, rupees, text, uuid } from "../../lib/schemas.js";
import { addressInput, adminOrder, orderStatus } from "../orders/orders.schemas.js";
import * as orders from "../orders/orders.service.js";
import { statusTitles } from "../orders/orders.view.js";
import * as returns from "../returns/returns.service.js";

export const adminOrderRoutes = Router();
const base = "/admin";
const tag = "Admin: orders";

const isWaiting = `EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.allocated < oi.quantity)`;
const views = {
  all: "true",
  payment: "o.status = 'pending_payment'",
  pack: `o.status = 'confirmed' AND NOT ${isWaiting}`,
  waiting: `o.status = 'confirmed' AND ${isWaiting}`,
  ship: "o.status = 'packed'",
  transit: "o.status IN ('on_the_way','out_for_delivery')",
  delivered: "o.status = 'delivered'",
  refund: "o.payment_status = 'refund_due'",
  closed: "o.status IN ('cancelled','returned')",
};
const orderSearch =
  "($1::text IS NULL OR (o.number || ' ' || o.ship_name || ' ' || o.ship_phone || ' ' || o.email::text || ' ' || coalesce(o.tracking_number,'')) ILIKE $1)";
const filters = `${orderSearch} AND ($2::date IS NULL OR o.created_at >= $2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
  AND ($3::date IS NULL OR o.created_at < ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
const listQuery = z.object({
  q: z.string().trim().max(100).optional().describe("Order number, name, phone, email or tracking number"),
  view: z
    .enum(["all", "payment", "pack", "waiting", "ship", "transit", "delivered", "refund", "closed"])
    .default("all")
    .describe("pack: ready to pack · waiting: needs stock first · ship: packed · refund: refund is due"),
  from: date.optional(),
  to: date.optional(),
});
const filterParams = (query: z.output<typeof listQuery>) => [query.q ? likeText(query.q) : null, query.from ?? null, query.to ?? null];

route(adminOrderRoutes, base, {
  method: "get",
  path: "/orders",
  tag,
  summary: "List, filter and search orders",
  access: "staff",
  query: pageQuery.extend(listQuery.shape),
  paged: true,
  handler: async ({ query }) => {
    const params = filterParams(query);
    const [items, counts] = await Promise.all([
      db.rows(
        `SELECT o.id, o.number, o.status, o.payment_method, o.payment_status, o.total_paise, o.ship_name AS customer, o.ship_city AS city,
                o.ship_phone AS phone, o.created_at, o.hold_expires_at, o.replacement_for IS NOT NULL AS is_replacement,
                (SELECT sum(quantity) FROM order_items oi WHERE oi.order_id = o.id) AS packs,
                (o.status IN ('pending_payment','confirmed') AND ${isWaiting}) AS is_waiting
           FROM orders o WHERE ${filters} AND ${views[query.view]} ORDER BY o.created_at DESC LIMIT $4 OFFSET $5`,
        [...params, query.limit, (query.page - 1) * query.limit],
      ),
      db.one<Record<string, number>>(
        `SELECT ${Object.entries(views).map(([name, condition]) => `count(*) FILTER (WHERE ${condition}) AS "${name}"`).join(", ")}
           FROM orders o WHERE ${filters}`,
        params,
      ),
    ]);
    const page = pageOf(
      items.map(({ totalPaise, ...item }) => ({
        ...item,
        total: toRupees(totalPaise),
        statusTitle: statusTitles[item.status as keyof typeof statusTitles],
      })),
      counts![query.view]!,
      query,
    );
    return { items: page.items, meta: { ...page.meta, counts } };
  },
});
route(adminOrderRoutes, base, {
  method: "get",
  path: "/orders/export",
  tag,
  summary: "Orders as CSV",
  description: "The same filters as the list. At most 10,000 orders.",
  access: "staff",
  query: listQuery,
  handler: async ({ query, res }) => {
    const rows = await db.rows(
      `SELECT o.*, (SELECT string_agg(quantity || ' × ' || product_name || ', ' || variant_label, '; ') FROM order_items oi WHERE oi.order_id = o.id) AS products
         FROM orders o WHERE ${filters} AND ${views[query.view]} ORDER BY o.created_at DESC LIMIT 10000`,
      filterParams(query),
    );
    res
      .attachment(`orders-${indianToday()}.csv`)
      .type("text/csv")
      .send(
        toCsv(
          ["Order", "Date", "Status", "Payment", "Payment status", "Products", "Subtotal", "Delivery", "Total", "Name", "Phone", "Email", "Address", "City", "State", "PIN", "Courier", "Tracking"],
          rows.map((o) => [
            o.number,
            new Date(o.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
            statusTitles[o.status as keyof typeof statusTitles],
            o.paymentMethod,
            o.paymentStatus,
            o.products,
            toRupees(o.subtotalPaise),
            toRupees(o.shippingPaise),
            toRupees(o.totalPaise),
            o.shipName,
            o.shipPhone,
            o.email,
            [o.shipLine1, o.shipLine2, o.shipLandmark].filter(Boolean).join(", "),
            o.shipCity,
            o.shipState,
            o.shipPincode,
            o.courier,
            o.trackingNumber,
          ]),
        ),
      );
  },
});
route(adminOrderRoutes, base, {
  method: "get",
  path: "/orders/:id",
  tag,
  summary: "One order with payments, history and reports",
  access: "staff",
  params: idParams,
  response: adminOrder,
  handler: ({ params }) => orders.adminOrder(params.id),
});
route(adminOrderRoutes, base, {
  method: "post",
  path: "/orders/:id/status",
  tag,
  summary: "Move an order to its next step",
  description: `confirmed → packed → on_the_way → out_for_delivery → delivered.

- **packed** needs all packs in stock; otherwise WAITING_FOR_STOCK. **confirmed** unpacks it again.
- **on_the_way** takes the packs out of stock. Send courier, trackingNumber and trackingUrl.
- **delivered** marks cash on delivery as paid.
- **returned**: the courier brought the parcel back. restock puts the packs on the shelf again.
- **cancelled** needs a note, which the customer sees. It releases the stock.`,
  access: "staff",
  params: idParams,
  body: z.object({
    status: orderStatus.exclude(["pending_payment"]),
    note: optionalText(300).describe("The customer can see it"),
    courier: optionalText(80),
    trackingNumber: optionalText(80),
    trackingUrl: z
      .union([z.url({ protocol: /^https?$/ }).max(500), z.literal("")])
      .nullish()
      .transform((value) => value || null),
    restock: z.boolean().default(false),
  }),
  response: adminOrder,
  handler: async ({ params, body, req, user }) => {
    await change(async (tx, events) => {
      const order = await orders.changeStatus(tx, events, params.id, body, user.id);
      await audit(tx, req, body.status, "order", params.id, { number: order.number, note: body.note });
    });
    return orders.adminOrder(params.id);
  },
});
route(adminOrderRoutes, base, {
  method: "post",
  path: "/orders/:id/payment",
  tag,
  summary: "Mark an online order as paid",
  description: "Confirms the order. Until a payment provider is connected, staff does this after checking the payment.",
  access: "staff",
  params: idParams,
  body: z.object({ method: z.enum(["upi", "card", "netbanking"]), reference: text(120, 3).describe("Transaction number") }),
  response: adminOrder,
  handler: async ({ params, body, req, user }) => {
    await change(async (tx, events) => {
      const order = await orders.recordPayment(tx, events, params.id, body.method, body.reference, user.id);
      await audit(tx, req, "payment", "order", params.id, { number: order.number, ...body });
    });
    return orders.adminOrder(params.id);
  },
});
route(adminOrderRoutes, base, {
  method: "post",
  path: "/orders/:id/refund",
  tag,
  summary: "Note a refund that was paid",
  description: "This does not move any money. Pay the refund first, then enter its transaction number here.",
  access: "staff",
  params: idParams,
  body: z.object({ amount: rupees.min(0.01), method: text(40).meta({ example: "upi" }), reference: text(120, 3) }),
  response: adminOrder,
  handler: async ({ params, body, req, user }) => {
    await change(async (tx, events) => {
      const order = await orders.recordRefund(tx, events, params.id, body, user.id);
      await audit(tx, req, "refund", "order", params.id, { number: order.number, ...body });
    });
    return orders.adminOrder(params.id);
  },
});
route(adminOrderRoutes, base, {
  method: "put",
  path: "/orders/:id/address",
  tag,
  summary: "Correct the delivery address",
  access: "staff",
  params: idParams,
  body: addressInput,
  response: adminOrder,
  handler: async ({ params, body, req, user }) => {
    await orders.changeAddress("id", params.id, body, user);
    await audit(db, req, "address", "order", params.id);
    return orders.adminOrder(params.id);
  },
});
route(adminOrderRoutes, base, {
  method: "put",
  path: "/orders/:id/staff-note",
  tag,
  summary: "Save a note only staff can see",
  access: "staff",
  params: idParams,
  body: z.object({ note: optionalText(1000) }),
  response: adminOrder,
  handler: async ({ params, body, req }) => {
    await transaction(async (tx) => {
      const row = await tx.one("UPDATE orders SET staff_note = $2 WHERE id = $1 RETURNING id", [params.id, body.note]);
      if (!row) throw notFound("This order");
      await audit(tx, req, "note", "order", params.id);
    });
    return orders.adminOrder(params.id);
  },
});

// ── Reports of faulty products ──
const returnTag = "Admin: returns";
route(adminOrderRoutes, base, {
  method: "get",
  path: "/returns",
  tag: returnTag,
  summary: "Reports of customers",
  access: "staff",
  query: pageQuery.extend({ status: z.enum(["requested", "approved", "rejected", "completed"]).optional() }),
  paged: true,
  handler: async ({ query }) => {
    const { items, total } = await returns.list(query.status, query.page, query.limit);
    return pageOf(items, total, query);
  },
});
route(adminOrderRoutes, base, {
  method: "get",
  path: "/returns/:id",
  tag: returnTag,
  summary: "One report",
  access: "staff",
  params: idParams,
  handler: ({ params }) => returns.one(params.id),
});
route(adminOrderRoutes, base, {
  method: "get",
  path: "/returns/photos/:photoId",
  tag: returnTag,
  summary: "A photo of a report",
  access: "staff",
  params: z.object({ photoId: uuid }),
  handler: async ({ params, res }) => {
    const file = await returns.photoFile(params.photoId);
    res.set("Cache-Control", "private, max-age=3600");
    await new Promise<void>((resolve, reject) => res.sendFile(file, (error) => (error ? reject(notFound("This photo")) : resolve())));
  },
});
route(adminOrderRoutes, base, {
  method: "post",
  path: "/returns/:id/decision",
  tag: returnTag,
  summary: "Replace, refund or reject",
  description:
    "replacement makes a free order from the shelf at once. refund marks the order as “refund due”; note the paid refund on the order afterwards. reject needs a note, which the customer sees.",
  access: "staff",
  params: idParams,
  body: z.object({ decision: z.enum(["replacement", "refund", "reject"]), note: optionalText(500) }),
  handler: async ({ params, body, req, user }) => {
    await change(async (tx, events) => {
      await returns.decide(tx, events, params.id, body, user.id);
      await audit(tx, req, body.decision, "return", params.id, { note: body.note });
    });
    return returns.one(params.id);
  },
});

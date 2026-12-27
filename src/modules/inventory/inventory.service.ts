import type { Db } from "../../db/pool.js";
import { env } from "../../config/env.js";
import { emailPage } from "../../lib/email.js";
import { ApiError, badRequest, conflict } from "../../lib/errors.js";
import type { Events } from "../../lib/events.js";
import { rooms } from "../../realtime/socket.js";
import { forgetCatalog } from "../catalog/catalog.service.js";

/*
 * How stock works
 *   on_hand   packs in the store room
 *   reserved  packs of on_hand promised to orders that have not shipped
 *   waiting   packs sold as backorder or pre-order that have not arrived
 *   available = on_hand - reserved
 *
 * Every function here locks the inventory rows first, always in the same order. So two customers can
 * never buy the same last pack, and two changes never wait for each other forever.
 */

export type SalePolicy = "deny" | "backorder" | "preorder";
export type StockRow = {
  variantId: string;
  onHand: number;
  reserved: number;
  waiting: number;
  lowStockThreshold: number;
  salePolicy: SalePolicy;
  oversellLimit: number | null;
  expectedDate: string | null;
};
export type MovementType = "received" | "sold" | "returned" | "damaged" | "expired" | "correction";

const stockColumns =
  "i.variant_id, i.on_hand, i.reserved, i.waiting, i.low_stock_threshold, i.sale_policy, i.oversell_limit, i.expected_date";

export const lockStock = (tx: Db, variantIds: string[]) =>
  tx.rows<StockRow>(
    `SELECT ${stockColumns} FROM inventory i WHERE variant_id = ANY($1) ORDER BY variant_id FOR UPDATE`,
    [variantIds],
  );

/** Locks the stock of everything in an order. Read the order's items only after this. */
export const lockStockOfOrder = (tx: Db, orderId: string) =>
  tx.rows<StockRow>(
    `SELECT ${stockColumns} FROM inventory i
      WHERE variant_id IN (SELECT variant_id FROM order_items WHERE order_id = $1)
      ORDER BY variant_id FOR UPDATE`,
    [orderId],
  );

/** Gives free packs to waiting orders, oldest order first. */
async function serveWaitingOrders(tx: Db, events: Events, variantIds: string[]) {
  const served = await tx.rows<{ orderId: string }>(
    `WITH free AS (
       SELECT variant_id, on_hand - reserved AS packs FROM inventory
        WHERE variant_id = ANY($1) AND on_hand > reserved AND waiting > 0
     ), queue AS (
       SELECT oi.id, oi.order_id, oi.variant_id, oi.quantity - oi.allocated AS need,
              sum(oi.quantity - oi.allocated) OVER (PARTITION BY oi.variant_id ORDER BY o.created_at, oi.id) AS up_to
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE oi.variant_id IN (SELECT variant_id FROM free) AND oi.allocated < oi.quantity
          AND o.status IN ('pending_payment', 'confirmed')
     ), given AS (
       SELECT q.id, q.order_id, q.variant_id, least(q.need, f.packs - (q.up_to - q.need))::int AS packs
         FROM queue q JOIN free f USING (variant_id) WHERE f.packs > q.up_to - q.need
     ), items AS (
       UPDATE order_items oi SET allocated = oi.allocated + g.packs FROM given g WHERE oi.id = g.id
     ), stock AS (
       UPDATE inventory i SET reserved = i.reserved + g.packs, waiting = i.waiting - g.packs
         FROM (SELECT variant_id, sum(packs)::int AS packs FROM given GROUP BY 1) g WHERE i.variant_id = g.variant_id
     )
     SELECT DISTINCT order_id FROM given`,
    [variantIds],
  );
  if (!served.length) return;

  const ready = await tx.rows<{ id: string; number: string; userId: string | null; email: string; status: string }>(
    `SELECT o.id, o.number, o.user_id, o.email, o.status FROM orders o
      WHERE o.id = ANY($1) AND o.status = 'confirmed'
        AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.allocated < oi.quantity)`,
    [served.map(({ orderId }) => orderId)],
  );
  for (const { id, number, userId, email } of ready) {
    events.notifyStaff({
      type: "order_ready",
      title: `Order ${number} can be packed`,
      body: "The packs it was waiting for have arrived.",
      link: `/orders/${id}`,
    });
    events.notifyUser(userId, {
      type: "order_ready",
      title: "Your products have arrived",
      body: `Everything in order ${number} is in stock now. We are packing it next.`,
      link: `/account/orders/${number}`,
      data: { orderNumber: number },
    });
    events.email(
      email,
      `Good news about order ${number}`,
      emailPage("Your products have arrived", [`Everything in order ${number} is in stock now. We are packing it next.`]),
    );
  }
}

/**
 * Call it after every change of stock, with the rows as they were before. It serves waiting orders,
 * warns staff about low stock and tells customers about products that are back.
 */
export async function afterStockChange(tx: Db, events: Events, before: StockRow[]) {
  const ids = before.map(({ variantId }) => variantId);
  if (!ids.length) return;
  await serveWaitingOrders(tx, events, ids);

  const after = await tx.rows<StockRow & { label: string; sku: string; name: string; slug: string; onSale: boolean }>(
    `SELECT ${stockColumns}, v.label, v.sku, p.name, p.slug, (v.is_active AND p.status = 'active') AS on_sale
       FROM inventory i JOIN variants v ON v.id = i.variant_id JOIN products p ON p.id = v.product_id
      WHERE i.variant_id = ANY($1)`,
    [ids],
  );
  const backInStock: typeof after = [];
  for (const now of after) {
    const old = before.find(({ variantId }) => variantId === now.variantId)!;
    const [was, is] = [old.onHand - old.reserved, now.onHand - now.reserved];
    const pack = `${now.name}, ${now.label}`;
    if (is <= 0 && was > 0)
      events.notifyStaff({
        type: "out_of_stock",
        title: `Sold out: ${pack}`,
        body:
          now.salePolicy === "deny"
            ? "Customers cannot order it until new stock arrives."
            : `Customers can still order it as ${now.salePolicy === "preorder" ? "a pre-order" : "a backorder"}.`,
        link: `/inventory?q=${encodeURIComponent(now.sku)}`,
      });
    else if (is <= now.lowStockThreshold && was > now.lowStockThreshold)
      events.notifyStaff({
        type: "low_stock",
        title: `Low stock: ${pack}`,
        body: `${is} left. Time to restock.`,
        link: `/inventory?q=${encodeURIComponent(now.sku)}`,
      });
    if (is > 0 && was <= 0 && now.onSale) backInStock.push(now);
  }

  if (backInStock.length) {
    const people = await tx.rows<{ userId: string; variantId: string; email: string | null }>(
      `DELETE FROM stock_alerts a USING users u WHERE u.id = a.user_id AND a.variant_id = ANY($1)
       RETURNING a.user_id, a.variant_id, u.email`,
      [backInStock.map(({ variantId }) => variantId)],
    );
    for (const { userId, variantId, email } of people) {
      const { name, label, slug } = backInStock.find((item) => item.variantId === variantId)!;
      const text = `${name}, ${label} is in stock again. You asked us to tell you.`;
      events.notifyUser(userId, { type: "back_in_stock", title: `${name} is back`, body: text, link: `/shop/${slug}` });
      events.email(
        email,
        `${name} is back in stock`,
        emailPage(`${name} is back`, [text], { text: "View product", url: `${env.STORE_URL}/shop/${slug}` }),
      );
    }
  }
  events.after(forgetCatalog);
  events.emit(rooms.staff, "inventory:changed", { variantIds: ids });
}

type Wanted = { variantId: string; quantity: number };
export type Reserved = { variantId: string; allocated: number; kind: "in_stock" | "backorder" | "preorder"; expectedDate: string | null };

/** How many packs of one kind can be ordered right now. null: no limit. */
export function sellable(stock: StockRow): number | null {
  const available = Math.max(stock.onHand - stock.reserved, 0);
  if (stock.salePolicy === "deny") return available;
  return stock.oversellLimit === null ? null : available + Math.max(stock.oversellLimit - stock.waiting, 0);
}

/**
 * Splits what is wanted into packs from the shelf and packs to wait for. Nothing is written yet.
 * `stock` has to be locked.
 */
export function planReservation(stock: StockRow[], wanted: Wanted[], onlyFromShelf = false) {
  const problems: { variantId: string; available: number }[] = [];
  const plan = wanted.map(({ variantId, quantity }): Reserved => {
    const row = stock.find((item) => item.variantId === variantId)!;
    const available = Math.max(row.onHand - row.reserved, 0);
    const limit = onlyFromShelf ? available : sellable(row);
    if (limit !== null && quantity > limit) problems.push({ variantId, available: limit });
    const allocated = Math.min(available, quantity);
    const waits = allocated < quantity;
    return {
      variantId,
      allocated,
      kind: waits ? (row.salePolicy === "preorder" ? "preorder" : "backorder") : "in_stock",
      expectedDate: waits ? row.expectedDate : null,
    };
  });
  return { plan, problems };
}

export const applyReservation = (tx: Db, plan: Reserved[], wanted: Wanted[]) =>
  tx.rows(
    `UPDATE inventory i SET reserved = i.reserved + p.allocated, waiting = i.waiting + p.waiting
       FROM unnest($1::uuid[], $2::int[], $3::int[]) AS p(variant_id, allocated, waiting)
      WHERE i.variant_id = p.variant_id`,
    [
      plan.map(({ variantId }) => variantId),
      plan.map(({ allocated }) => allocated),
      plan.map(({ allocated }, index) => wanted[index]!.quantity - allocated),
    ],
  );

/** Gives back what a cancelled order held. Its stock has to be locked and its status already changed. */
export const releaseOrderStock = (tx: Db, orderId: string) =>
  tx.rows(
    `WITH held AS (
       SELECT variant_id, sum(allocated)::int AS allocated, sum(quantity - allocated)::int AS waiting
         FROM order_items WHERE order_id = $1 GROUP BY 1
     ), items AS (UPDATE order_items SET allocated = 0 WHERE order_id = $1)
     UPDATE inventory i SET reserved = i.reserved - h.allocated, waiting = i.waiting - h.waiting
       FROM held h WHERE i.variant_id = h.variant_id`,
    [orderId],
  );

/** The parcel leaves: its packs are gone from the store room. */
export const shipOrderStock = (tx: Db, orderId: string, actorId: string) =>
  tx.rows(
    `WITH packs AS (SELECT variant_id, sum(quantity)::int AS n FROM order_items WHERE order_id = $1 GROUP BY 1),
          stock AS (UPDATE inventory i SET on_hand = i.on_hand - p.n, reserved = i.reserved - p.n
                      FROM packs p WHERE i.variant_id = p.variant_id RETURNING i.variant_id, i.on_hand, p.n)
     INSERT INTO stock_movements (variant_id, type, quantity, on_hand_after, order_id, actor_id)
     SELECT variant_id, 'sold', -n, on_hand, $1, $2 FROM stock`,
    [orderId, actorId],
  );

/** A parcel came back unopened and goes on the shelf again. */
export const restockOrder = (tx: Db, orderId: string, actorId: string) =>
  tx.rows(
    `WITH packs AS (SELECT variant_id, sum(quantity)::int AS n FROM order_items WHERE order_id = $1 GROUP BY 1),
          stock AS (UPDATE inventory i SET on_hand = i.on_hand + p.n
                      FROM packs p WHERE i.variant_id = p.variant_id RETURNING i.variant_id, i.on_hand, p.n)
     INSERT INTO stock_movements (variant_id, type, quantity, on_hand_after, order_id, actor_id, note)
     SELECT variant_id, 'returned', n, on_hand, $1, $2, 'Parcel came back' FROM stock`,
    [orderId, actorId],
  );

export type StockChange = { variantId: string; type: Exclude<MovementType, "sold">; quantity: number; note: string | null };

/**
 * Staff adds, removes or counts packs. For "correction" the quantity is the counted number, for all
 * other types the number of packs added or removed.
 */
export async function changeStock(tx: Db, events: Events, changes: StockChange[], actorId: string) {
  const before = await lockStock(tx, changes.map(({ variantId }) => variantId));
  const deltas = changes.map(({ variantId, type, quantity }) => {
    const row = before.find((item) => item.variantId === variantId);
    if (!row) throw badRequest("UNKNOWN_VARIANT", "One of the pack sizes does not exist.");
    if (type === "correction") return quantity - row.onHand;
    return type === "damaged" || type === "expired" ? -quantity : quantity;
  });

  for (const [index, { variantId }] of changes.entries()) {
    const row = before.find((item) => item.variantId === variantId)!;
    const next = row.onHand + deltas[index]!;
    if (next < 0) throw conflict("NOT_ENOUGH_STOCK", `Only ${row.onHand} packs are in stock.`, { variantId });
    if (next < row.reserved) await takeBackFromOrders(tx, events, variantId, row.reserved - next);
  }

  const real = changes.map((change, index) => ({ ...change, delta: deltas[index]! })).filter(({ delta }) => delta !== 0);
  if (real.length)
    await tx.rows(
      `WITH c AS (SELECT * FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[]) AS c(variant_id, delta, type, note)),
            stock AS (UPDATE inventory i SET on_hand = i.on_hand + c.delta FROM c WHERE i.variant_id = c.variant_id
                      RETURNING i.variant_id, i.on_hand)
       INSERT INTO stock_movements (variant_id, type, quantity, on_hand_after, note, actor_id)
       SELECT c.variant_id, c.type, c.delta, s.on_hand, c.note, $5 FROM c JOIN stock s USING (variant_id)`,
      [
        real.map(({ variantId }) => variantId),
        real.map(({ delta }) => delta),
        real.map(({ type }) => type),
        real.map(({ note }) => note),
        actorId,
      ],
    );
  await afterStockChange(tx, events, before);
}

/** Packs promised to orders turn out to be broken or missing: the newest orders have to wait for new ones. */
async function takeBackFromOrders(tx: Db, events: Events, variantId: string, packs: number) {
  const affected = await tx.rows<{ number: string; id: string; packs: number }>(
    `WITH queue AS (
       SELECT oi.id, o.id AS order_id, o.number, oi.allocated,
              sum(oi.allocated) OVER (ORDER BY o.created_at DESC, oi.id DESC) AS up_to
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE oi.variant_id = $1 AND oi.allocated > 0 AND o.status IN ('pending_payment', 'confirmed')
     ), taken AS (
       SELECT id, order_id, number, least(allocated, $2 - (up_to - allocated))::int AS packs
         FROM queue WHERE up_to - allocated < $2
     ), items AS (
       UPDATE order_items oi SET allocated = oi.allocated - t.packs, kind = 'backorder' FROM taken t WHERE oi.id = t.id
     )
     SELECT order_id AS id, number, packs FROM taken`,
    [variantId, packs],
  );
  const found = affected.reduce((sum, order) => sum + order.packs, 0);
  if (found < packs)
    throw conflict(
      "PACKED_ORDERS",
      `${packs - found} of these packs are already in packed parcels. Unpack those orders first.`,
      { variantId },
    );
  await tx.rows("UPDATE inventory SET reserved = reserved - $2, waiting = waiting + $2 WHERE variant_id = $1", [
    variantId,
    packs,
  ]);
  events.notifyStaff({
    type: "stock_shortage",
    title: `${affected.length} ${affected.length === 1 ? "order has" : "orders have"} to wait for stock`,
    body: `Not enough packs are left for ${affected.map(({ number }) => number).slice(0, 5).join(", ")}${affected.length > 5 ? " and others" : ""}.`,
    link: "/orders?view=waiting",
  });
}

export const outOfStock = (items: { name: string; size: string; available: number }[]) =>
  new ApiError(
    409,
    "OUT_OF_STOCK",
    items
      .map(({ name, size, available }) =>
        available > 0 ? `Only ${available} of ${name}, ${size} can be ordered.` : `${name}, ${size} is sold out.`,
      )
      .join(" "),
    items,
  );

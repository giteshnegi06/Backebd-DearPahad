import { randomInt, randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { type Db, db } from "../../db/pool.js";
import { emailPage } from "../../lib/email.js";
import { ApiError, badRequest, conflict, notFound } from "../../lib/errors.js";
import { change, type Events } from "../../lib/events.js";
import { formatRupees, toPaise, toRupees } from "../../lib/format.js";
import { rooms } from "../../realtime/socket.js";
import type { SignedIn } from "../../middleware/auth.js";
import {
  afterStockChange,
  applyReservation,
  lockStockOfOrder,
  outOfStock,
  planReservation,
  releaseOrderStock,
  restockOrder,
  shipOrderStock,
  type StockRow,
} from "../inventory/inventory.service.js";
import { deliveryFor, getSettings } from "../settings/settings.service.js";
import type { AddressInput } from "./orders.schemas.js";
import {
  adminOrderView,
  beforeShipping,
  loadOrders,
  type OrderRow,
  type OrderStatus,
  orderView,
  type PaymentMethod,
  statusTitles,
  trackingView,
} from "./orders.view.js";
import { type CartLine, shippingPaise } from "./quote.js";

// No 0/O, 1/I/L: people read order numbers out on the phone.
const letters = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const newNumber = () => "DP" + Array.from({ length: 8 }, () => letters[randomInt(letters.length)]).join("");

const customerLink = (number: string) => `/account/orders/${number}`;

const addEvent = (tx: Db, orderId: string, status: OrderStatus, note: string | null, actorId: string | null, isInternal = false) =>
  tx.rows("INSERT INTO order_events (order_id, status, note, actor_id, is_internal) VALUES ($1,$2,$3,$4,$5)", [
    orderId,
    status,
    note,
    actorId,
    isInternal,
  ]);

/** Tells the open pages of the customer and of all staff to load the order again. */
function announce(events: Events, order: Pick<OrderRow, "userId" | "number">, status: string, paymentStatus: string) {
  const payload = { number: order.number, status, paymentStatus };
  if (order.userId) events.emit(rooms.user(order.userId), "order:updated", payload);
  events.emit(rooms.staff, "order:updated", payload);
}

// ── Placing an order ──
type NewOrder = {
  user: SignedIn | undefined;
  email: string;
  lines: CartLine[];
  address: AddressInput;
  paymentMethod: Exclude<PaymentMethod, "none">;
  customerNote: string | null;
  expectedTotal: number | undefined;
  idempotencyKey: string | null;
};
type SaleRow = StockRow & {
  label: string;
  sku: string;
  pricePaise: number;
  originalPricePaise: number | null;
  name: string;
  slug: string;
  image: string | null;
};

const saleRows = (tx: Db, by: "keys" | "ids", params: unknown[]) =>
  tx.rows<SaleRow>(
    `SELECT i.variant_id, i.on_hand, i.reserved, i.waiting, i.low_stock_threshold, i.sale_policy, i.oversell_limit,
            i.expected_date, v.label, v.sku, v.price_paise, v.original_price_paise, p.name, p.slug, p.image
       FROM inventory i JOIN variants v ON v.id = i.variant_id JOIN products p ON p.id = v.product_id
       JOIN categories c ON c.id = p.category_id
      WHERE ${
        by === "ids"
          ? "i.variant_id = ANY($1)"
          : "(p.slug, v.label) IN (SELECT * FROM unnest($1::text[], $2::text[])) AND v.is_active AND p.status = 'active' AND c.is_active"
      }
      ORDER BY i.variant_id FOR UPDATE OF i`,
    params,
  );

type InsertOrder = {
  userId: string | null;
  email: string;
  address: AddressInput;
  isRemote: boolean;
  paymentMethod: PaymentMethod;
  status: "pending_payment" | "confirmed";
  shipping: number;
  holdMinutes: number | null;
  customerNote: string | null;
  idempotencyKey: string | null;
  replacementFor: string | null;
  free: boolean;
  onlyFromShelf: boolean;
  actorId: string | null;
};

/** Writes an order whose stock rows are locked, and reserves its packs. */
async function insertOrder(tx: Db, stock: SaleRow[], wanted: { variantId: string; quantity: number }[], order: InsertOrder) {
  const { plan, problems } = planReservation(stock, wanted, order.onlyFromShelf);
  if (problems.length)
    throw outOfStock(
      problems.map(({ variantId, available }) => {
        const { name, label, slug } = stock.find((row) => row.variantId === variantId)!;
        return { name, slug, size: label, available };
      }),
    );

  const id = randomUUID();
  const number = newNumber();
  const items = wanted.map(({ variantId, quantity }, index) => {
    const row = stock.find((item) => item.variantId === variantId)!;
    const { allocated, kind, expectedDate } = plan[index]!;
    return {
      variant_id: variantId,
      product_name: row.name,
      product_slug: row.slug,
      variant_label: row.label,
      sku: row.sku,
      image: row.image,
      unit_price_paise: order.free ? 0 : row.pricePaise,
      original_unit_price_paise: order.free ? null : row.originalPricePaise,
      quantity,
      allocated,
      kind,
      expected_date: expectedDate,
    };
  });
  const subtotal = items.reduce((sum, item) => sum + item.unit_price_paise * item.quantity, 0);
  const { address } = order;
  const confirmed = order.status === "confirmed";

  await Promise.all([
    tx.rows(
      `INSERT INTO orders (id, number, user_id, email, status, payment_method, payment_status, subtotal_paise, shipping_paise,
          total_paise, ship_name, ship_phone, ship_line1, ship_line2, ship_landmark, ship_city, ship_state, ship_pincode,
          is_remote, customer_note, idempotency_key, replacement_for, hold_expires_at, confirmed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8::int+$9::int,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
          now() + make_interval(mins => $22), CASE WHEN $5 = 'confirmed' THEN now() END)`,
      [
        id,
        number,
        order.userId,
        order.email,
        order.status,
        order.paymentMethod,
        order.paymentMethod === "none" ? "not_needed" : "pending",
        subtotal,
        order.shipping,
        address.name,
        address.phone,
        address.line1,
        address.line2,
        address.landmark,
        address.city,
        address.state,
        address.pincode,
        order.isRemote,
        order.customerNote,
        order.idempotencyKey,
        order.replacementFor,
        confirmed ? null : order.holdMinutes,
      ],
    ),
    tx.rows(
      `INSERT INTO order_items (order_id, variant_id, product_name, product_slug, variant_label, sku, image, unit_price_paise,
          original_unit_price_paise, quantity, allocated, kind, expected_date)
       SELECT $1, x.* FROM jsonb_to_recordset($2::jsonb) AS x(variant_id uuid, product_name text, product_slug text,
          variant_label text, sku text, image text, unit_price_paise int, original_unit_price_paise int, quantity int,
          allocated int, kind text, expected_date date)`,
      [id, JSON.stringify(items)],
    ),
    applyReservation(tx, plan, wanted),
    addEvent(tx, id, order.status, null, order.actorId),
  ]);
  return { id, number, items, subtotal, total: subtotal + order.shipping };
}

type Sent = {
  number: string;
  email: string;
  items: { product_name: string; variant_label: string; quantity: number; allocated: number }[];
  total: number;
  shipping: number;
  paymentMethod: PaymentMethod;
};
function confirmationEmail(events: Events, { number, email, items, total, shipping, paymentMethod }: Sent) {
  const waits = items.some(({ allocated, quantity }) => allocated < quantity);
  events.email(
    email,
    `Order ${number} is confirmed`,
    emailPage(
      "Thank you for your order",
      [
        `Your order number is ${number}. Keep it: with your mobile number it shows where your parcel is.`,
        items.map((item) => `${item.quantity} × ${item.product_name}, ${item.variant_label}`).join("\n"),
        `Total: ${formatRupees(total)}${shipping ? `, delivery ${formatRupees(shipping)} included` : ", delivery is free"}${paymentMethod === "cod" ? ". Please pay on delivery." : "."}`,
        ...(waits ? ["Some of it has to arrive at our store first. We tell you as soon as it does."] : []),
      ],
      { text: "Track order", url: `${env.STORE_URL}/track-order` },
    ),
  );
}

export async function placeOrder(input: NewOrder) {
  const { user, lines, address, paymentMethod, idempotencyKey } = input;
  const [settings, delivery] = await Promise.all([getSettings(), deliveryFor(address.pincode)]);
  if (!user && !settings.guestCheckout) throw new ApiError(401, "UNAUTHORIZED", "Please sign in to order.");
  if (!delivery.isServiceable)
    throw badRequest("PIN_NOT_SERVICEABLE", `We cannot deliver to PIN code ${address.pincode} yet.`);
  if (paymentMethod === "cod" ? !delivery.codAvailable : !settings.onlinePaymentsEnabled)
    throw badRequest(
      "PAYMENT_METHOD_UNAVAILABLE",
      paymentMethod === "cod"
        ? "Cash on delivery is not available for this address."
        : "Online payment is not available yet. Please choose cash on delivery.",
    );

  const number = await change(async (tx, events) => {
    // Sent together. The second one runs after the locks, so it sees an order that a parallel twin
    // of this request has just placed.
    const [stock, existing] = await Promise.all([
      saleRows(tx, "keys", [lines.map(({ slug }) => slug), lines.map(({ size }) => size)]),
      idempotencyKey
        ? tx.one<{ number: string }>(
            "SELECT number FROM orders WHERE user_id IS NOT DISTINCT FROM $1 AND idempotency_key = $2 AND email = $3",
            [user?.id ?? null, idempotencyKey, input.email],
          )
        : undefined,
    ]);
    if (existing) return existing.number;

    const find = (line: CartLine) => stock.find(({ slug, label }) => slug === line.slug && label === line.size);
    const gone = lines.filter((line) => !find(line));
    if (gone.length)
      throw conflict("NOT_FOR_SALE", "A product in your cart is no longer sold. Please remove it.", gone);
    const wanted = lines.map((line) => ({ variantId: find(line)!.variantId, quantity: line.quantity }));

    const subtotal = lines.reduce((sum, line) => sum + find(line)!.pricePaise * line.quantity, 0);
    const shipping = shippingPaise(subtotal, settings);
    if (input.expectedTotal !== undefined && toPaise(input.expectedTotal) !== subtotal + shipping)
      throw conflict("PRICE_CHANGED", "A price has changed. Please check your cart again.", {
        subtotal: toRupees(subtotal),
        shipping: toRupees(shipping),
        total: toRupees(subtotal + shipping),
      });

    const status = paymentMethod === "cod" ? "confirmed" : "pending_payment";
    const order = await insertOrder(tx, stock, wanted, {
      userId: user?.id ?? null,
      email: input.email,
      address,
      isRemote: delivery.isRemote,
      paymentMethod,
      status,
      shipping,
      holdMinutes: settings.paymentHoldMinutes,
      customerNote: input.customerNote,
      idempotencyKey,
      replacementFor: null,
      free: false,
      onlyFromShelf: false,
      actorId: user?.id ?? null,
    });

    const waits = order.items.some(({ allocated, quantity }) => allocated < quantity);
    if (status === "confirmed") {
      confirmationEmail(events, { ...order, email: input.email, shipping, paymentMethod });
      events.notifyUser(user?.id ?? null, {
        type: "order_confirmed",
        title: "Thank you for your order",
        body: `Order ${order.number} is confirmed. ${waits ? "Some products have to arrive at our store first." : "We are packing it next."}`,
        link: customerLink(order.number),
        data: { orderNumber: order.number },
      });
    }
    events.notifyStaff({
      type: "new_order",
      title: `New order ${order.number}`,
      body: `${address.name}, ${address.city} · ${formatRupees(order.total)}${status === "pending_payment" ? " · waiting for payment" : ""}${waits ? " · waiting for stock" : ""}`,
      link: `/orders/${order.id}`,
    });
    announce(events, { userId: user?.id ?? null, number: order.number }, status, "pending");
    await Promise.all([
      user &&
        tx.rows("DELETE FROM cart_items WHERE user_id = $1 AND variant_id = ANY($2)", [
          user.id,
          wanted.map(({ variantId }) => variantId),
        ]),
      afterStockChange(tx, events, stock),
    ]);
    return order.number;
  });
  return customerOrder(number);
}

/** Sends faulty products again, free of charge. Only packs from the shelf, so the customer does not wait twice. */
export async function insertReplacement(
  tx: Db,
  events: Events,
  original: OrderRow,
  wanted: { variantId: string; quantity: number }[],
  actorId: string,
) {
  const stock = await saleRows(tx, "ids", [wanted.map(({ variantId }) => variantId)]);
  const order = await insertOrder(tx, stock, wanted, {
    userId: original.userId,
    email: original.email,
    address: {
      name: original.shipName,
      phone: original.shipPhone,
      line1: original.shipLine1,
      line2: original.shipLine2,
      landmark: original.shipLandmark,
      city: original.shipCity,
      state: original.shipState,
      pincode: original.shipPincode,
    },
    isRemote: original.isRemote,
    paymentMethod: "none",
    status: "confirmed",
    shipping: 0,
    holdMinutes: null,
    customerNote: null,
    idempotencyKey: null,
    replacementFor: original.id,
    free: true,
    onlyFromShelf: true,
    actorId,
  });
  await afterStockChange(tx, events, stock);
  announce(events, { userId: original.userId, number: order.number }, "confirmed", "not_needed");
  return order;
}

// ── Reading ──
async function customerOrder(number: string) {
  const [[order], settings] = await Promise.all([loadOrders(db, "WHERE o.number = $1", [number]), getSettings()]);
  return orderView(order!, settings);
}
export async function orderOfUser(userId: string, number: string) {
  const [[order], settings] = await Promise.all([
    loadOrders(db, "WHERE o.number = $1 AND o.user_id = $2", [number, userId]),
    getSettings(),
  ]);
  if (!order) throw notFound("This order");
  return orderView(order, settings);
}
export async function ordersOfUser(userId: string, page: number, limit: number) {
  const [orders, count, settings] = await Promise.all([
    loadOrders(db, "WHERE o.user_id = $1 ORDER BY o.created_at DESC LIMIT $2 OFFSET $3", [userId, limit, (page - 1) * limit]),
    db.one<{ count: number }>("SELECT count(*) FROM orders WHERE user_id = $1", [userId]),
    getSettings(),
  ]);
  return { orders: orders.map((order) => orderView(order, settings)), total: count!.count };
}
export async function track(number: string, phone: string) {
  const [[order], settings] = await Promise.all([
    loadOrders(db, "WHERE o.number = $1 AND o.ship_phone = $2", [number.toUpperCase(), phone]),
    getSettings(),
  ]);
  if (!order) throw new ApiError(404, "NOT_FOUND", "We found no order with this number and mobile number.");
  return trackingView(order, settings);
}
export async function adminOrder(id: string) {
  const [[order], payments, returns, replacements, settings] = await Promise.all([
    loadOrders(db, "WHERE o.id = $1", [id]),
    db.rows(
      `SELECT p.id, p.kind, p.method, p.amount_paise, p.reference, u.name AS recorded_by, p.created_at
         FROM payments p LEFT JOIN users u ON u.id = p.recorded_by WHERE p.order_id = $1 ORDER BY p.created_at`,
      [id],
    ),
    db.rows("SELECT id, status, reason, wanted, outcome, created_at FROM return_requests WHERE order_id = $1 ORDER BY created_at", [id]),
    db.rows("SELECT id, number, status FROM orders WHERE replacement_for = $1", [id]),
    getSettings(),
  ]);
  if (!order) throw notFound("This order");
  return {
    ...adminOrderView(order, settings),
    payments: payments.map(({ amountPaise, ...payment }) => ({ ...payment, amount: toRupees(amountPaise) })),
    returns,
    replacements,
    replacementFor: order.replacementFor,
  };
}

// ── Changing ──
/** Locks an order. Everything that changes an order starts here, and locks stock only afterwards. */
export async function lockOrder(tx: Db, where: "id" | "number", value: string, userId?: string) {
  const locked = await tx.one<{ id: string }>(
    `SELECT id FROM orders WHERE ${where} = $1 ${userId ? "AND user_id = $2" : ""} FOR UPDATE`,
    userId ? [value, userId] : [value],
  );
  if (!locked) throw notFound("This order");
  return (await loadOrders(tx, "WHERE o.id = $1", [locked.id]))[0]!;
}

async function cancel(tx: Db, events: Events, order: OrderRow, reason: string, actorId: string | null, by: "customer" | "staff" | "system") {
  if (!beforeShipping.includes(order.status))
    throw conflict("CANNOT_CANCEL", "The parcel has already left us, so the order can no longer be cancelled.");
  const paymentStatus = order.paymentStatus === "paid" ? "refund_due" : "not_needed";
  await tx.rows(
    `UPDATE orders SET status = 'cancelled', payment_status = $2, cancel_reason = $3, closed_at = now(), hold_expires_at = NULL
      WHERE id = $1`,
    [order.id, paymentStatus, reason],
  );
  const stock = await lockStockOfOrder(tx, order.id);
  await releaseOrderStock(tx, order.id);
  await Promise.all([addEvent(tx, order.id, "cancelled", reason, actorId), afterStockChange(tx, events, stock)]);

  const refund = paymentStatus === "refund_due" ? ` We refund ${formatRupees(order.totalPaise)}.` : "";
  events.notifyUser(order.userId, {
    type: "order_cancelled",
    title: `Order ${order.number} is cancelled`,
    body: `${by === "customer" ? "As you asked." : reason}${refund}`,
    link: customerLink(order.number),
    data: { orderNumber: order.number },
  });
  events.email(
    order.email,
    `Order ${order.number} is cancelled`,
    emailPage("Your order is cancelled", [`Order ${order.number} is cancelled. ${by === "customer" ? "" : reason}${refund}`]),
  );
  if (by !== "staff")
    events.notifyStaff({
      type: "order_cancelled",
      title: `Order ${order.number} was cancelled`,
      body: `${reason}${refund ? " A refund is due." : ""}`,
      link: `/orders/${order.id}`,
    });
  announce(events, order, "cancelled", paymentStatus);
}

export async function cancelByCustomer(user: SignedIn, number: string, reason: string | null) {
  await change(async (tx, events) => {
    const order = await lockOrder(tx, "number", number, user.id);
    await cancel(tx, events, order, reason ?? "Cancelled by the customer", user.id, "customer");
  });
  return orderOfUser(user.id, number);
}

/** Online orders that nobody paid give their stock back. */
export async function cancelUnpaidOrders() {
  const expired = await db.rows<{ id: string }>(
    "SELECT id FROM orders WHERE status = 'pending_payment' AND hold_expires_at < now() ORDER BY hold_expires_at LIMIT 50",
  );
  for (const { id } of expired)
    await change(async (tx, events) => {
      const order = await lockOrder(tx, "id", id);
      // It may have been paid while this was waiting for the lock.
      if (order.status === "pending_payment")
        await cancel(tx, events, order, "We did not receive a payment in time.", null, "system");
    });
  return expired.length;
}

export async function changeAddress(where: "id" | "number", value: string, address: AddressInput, actor: SignedIn, userId?: string) {
  const delivery = await deliveryFor(address.pincode);
  if (!delivery.isServiceable)
    throw badRequest("PIN_NOT_SERVICEABLE", `We cannot deliver to PIN code ${address.pincode} yet.`);
  await change(async (tx, events) => {
    const order = await lockOrder(tx, where, value, userId);
    if (!beforeShipping.includes(order.status))
      throw conflict("ALREADY_SHIPPED", "The parcel has already left us, so the address can no longer be changed.");
    if (order.paymentMethod === "cod" && !delivery.codAvailable)
      throw badRequest("PAYMENT_METHOD_UNAVAILABLE", "Cash on delivery is not available for this address.");
    await tx.rows(
      `UPDATE orders SET ship_name=$2, ship_phone=$3, ship_line1=$4, ship_line2=$5, ship_landmark=$6, ship_city=$7,
              ship_state=$8, ship_pincode=$9, is_remote=$10 WHERE id=$1`,
      [
        order.id,
        address.name,
        address.phone,
        address.line1,
        address.line2,
        address.landmark,
        address.city,
        address.state,
        address.pincode,
        delivery.isRemote,
      ],
    );
    await addEvent(tx, order.id, order.status, "The delivery address was changed", actor.id, true);
    if (userId)
      events.notifyStaff({
        type: "address_changed",
        title: `New address for ${order.number}`,
        body: `${address.city}, ${address.pincode}${order.status === "packed" ? ". The parcel is already packed: change its label." : ""}`,
        link: `/orders/${order.id}`,
      });
    announce(events, order, order.status, order.paymentStatus);
  });
}

/** Where an order can go from each status. Payment moves pending_payment on, see recordPayment. */
export const nextStatuses: Record<OrderStatus, OrderStatus[]> = {
  pending_payment: ["cancelled"],
  confirmed: ["packed", "cancelled"],
  packed: ["on_the_way", "confirmed", "cancelled"],
  on_the_way: ["out_for_delivery", "delivered", "returned"],
  out_for_delivery: ["delivered", "on_the_way", "returned"],
  delivered: [],
  cancelled: [],
  returned: [],
};

export type StatusChange = {
  status: Exclude<OrderStatus, "pending_payment">;
  note: string | null;
  courier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  restock: boolean;
};

const customerTexts: Partial<Record<OrderStatus, (order: OrderRow, input: StatusChange) => string>> = {
  packed: () => "Your parcel is ready for the courier.",
  on_the_way: (_, { courier, trackingNumber }) =>
    `${courier ? `${courier} has your parcel` : "The courier has your parcel"}${trackingNumber ? `. Tracking number: ${trackingNumber}` : ""}.`,
  out_for_delivery: ({ paymentMethod, totalPaise }) =>
    `It arrives today. Please keep your phone on${paymentMethod === "cod" ? ` and ${formatRupees(totalPaise)} ready` : ""}.`,
  delivered: () => "A little piece of the mountains is yours. If something is wrong with it, please tell us soon.",
  returned: () => "The courier could not deliver your parcel and has brought it back to us. We will contact you.",
};

export async function changeStatus(tx: Db, events: Events, id: string, input: StatusChange, actorId: string) {
  const order = await lockOrder(tx, "id", id);
  const { status, note } = input;
  if (!nextStatuses[order.status].includes(status))
    throw conflict(
      "WRONG_STATUS",
      `An order that is “${statusTitles[order.status]}” cannot become “${statusTitles[status]}”.`,
      { status: order.status, allowed: nextStatuses[order.status] },
    );
  if (status === "cancelled") {
    if (!note) throw badRequest("REASON_NEEDED", "Please enter a reason. The customer will see it.");
    await cancel(tx, events, order, note, actorId, "staff");
    return order;
  }

  // After a failed delivery the parcel is "on the way" again, but it left the store room only once.
  const leaves = status === "on_the_way" && order.status === "packed";
  const comesBack = status === "returned" && input.restock;
  let stock: StockRow[] = [];
  if (status === "packed" || leaves || comesBack) {
    stock = await lockStockOfOrder(tx, id);
    if (status === "packed") {
      // Read after the lock: a stock count may just have taken packs away.
      const waiting = await tx.rows<{ productName: string; variantLabel: string; missing: number }>(
        "SELECT product_name, variant_label, quantity - allocated AS missing FROM order_items WHERE order_id = $1 AND allocated < quantity",
        [id],
      );
      if (waiting.length)
        throw conflict(
          "WAITING_FOR_STOCK",
          `Not in stock yet: ${waiting.map((item) => `${item.missing} × ${item.productName}, ${item.variantLabel}`).join("; ")}.`,
        );
    }
    if (leaves) await shipOrderStock(tx, id, actorId);
    if (comesBack) await restockOrder(tx, id, actorId);
  }

  let { paymentStatus } = order;
  if (status === "delivered" && order.paymentMethod === "cod" && paymentStatus === "pending") {
    paymentStatus = "paid";
    await tx.rows(
      "INSERT INTO payments (order_id, kind, method, amount_paise, reference, recorded_by) VALUES ($1, 'payment', 'cod', $2, 'Paid on delivery', $3)",
      [id, order.totalPaise, actorId],
    );
  }
  if (status === "returned") paymentStatus = paymentStatus === "paid" ? "refund_due" : "not_needed";

  await Promise.all([
    tx.rows(
      `UPDATE orders SET status = $2, payment_status = $3,
              courier = coalesce($4, courier), tracking_number = coalesce($5, tracking_number), tracking_url = coalesce($6, tracking_url),
              packed_at = CASE WHEN $2 = 'packed' THEN now() WHEN $2 = 'confirmed' THEN NULL ELSE packed_at END,
              shipped_at = CASE WHEN $2 = 'on_the_way' THEN coalesce(shipped_at, now()) ELSE shipped_at END,
              delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END,
              closed_at = CASE WHEN $2 IN ('delivered','returned') THEN now() ELSE closed_at END
        WHERE id = $1`,
      [id, status, paymentStatus, input.courier, input.trackingNumber, input.trackingUrl],
    ),
    // Unpacking is nothing the customer has to know.
    addEvent(tx, id, status, note, actorId, status === "confirmed"),
    leaves || comesBack ? afterStockChange(tx, events, stock) : undefined,
  ]);

  const describe = customerTexts[status];
  if (describe) {
    const body = describe(order, input);
    events.notifyUser(order.userId, {
      type: `order_${status}`,
      title: `${statusTitles[status]}: order ${order.number}`,
      body,
      link: customerLink(order.number),
      data: { orderNumber: order.number },
    });
    if (status !== "packed")
      events.email(
        order.email,
        `${statusTitles[status]}: order ${order.number}`,
        emailPage(statusTitles[status], [`Order ${order.number}: ${body}`], {
          text: "Track order",
          url: `${env.STORE_URL}/track-order`,
        }),
      );
  }
  announce(events, order, status, paymentStatus);
  return order;
}

/** The money for an online order has arrived. A payment provider's webhook would call this too. */
export async function recordPayment(tx: Db, events: Events, id: string, method: string, reference: string, actorId: string | null) {
  const order = await lockOrder(tx, "id", id);
  if (order.status !== "pending_payment")
    throw conflict("WRONG_STATUS", "Only an order that waits for payment can be marked as paid.");
  await Promise.all([
    tx.rows(
      "UPDATE orders SET status = 'confirmed', payment_status = 'paid', payment_method = $2, confirmed_at = now(), hold_expires_at = NULL WHERE id = $1",
      [id, method],
    ),
    tx.rows(
      "INSERT INTO payments (order_id, kind, method, amount_paise, reference, recorded_by) VALUES ($1,'payment',$2,$3,$4,$5)",
      [id, method, order.totalPaise, reference, actorId],
    ),
    addEvent(tx, id, "confirmed", "Payment received", actorId),
  ]);
  confirmationEmail(events, {
    number: order.number,
    email: order.email,
    items: order.items.map((item) => ({ ...item, product_name: item.productName, variant_label: item.variantLabel })),
    total: order.totalPaise,
    shipping: order.shippingPaise,
    paymentMethod: method as PaymentMethod,
  });
  events.notifyUser(order.userId, {
    type: "order_confirmed",
    title: "Payment received",
    body: `Order ${order.number} is confirmed. Thank you!`,
    link: customerLink(order.number),
    data: { orderNumber: order.number },
  });
  announce(events, order, "confirmed", "paid");
  return order;
}

/** Notes a refund that was paid. The sum of all refunds can never be more than what the customer paid. */
export async function recordRefund(
  tx: Db,
  events: Events,
  id: string,
  input: { amount: number; method: string; reference: string },
  actorId: string,
) {
  const order = await lockOrder(tx, "id", id);
  const sums = await tx.one<{ paid: number; refunded: number }>(
    `SELECT coalesce(sum(amount_paise) FILTER (WHERE kind = 'payment'), 0) AS paid,
            coalesce(sum(amount_paise) FILTER (WHERE kind = 'refund'), 0) AS refunded FROM payments WHERE order_id = $1`,
    [id],
  );
  const amount = toPaise(input.amount);
  const left = sums!.paid - sums!.refunded;
  if (amount > left)
    throw conflict("REFUND_TOO_HIGH", left ? `At most ${formatRupees(left)} can be refunded.` : "Nothing is left to refund.");
  if (!["delivered", "cancelled", "returned"].includes(order.status))
    throw conflict("WRONG_STATUS", "Cancel the order first, then refund it.");
  const paymentStatus = amount === left ? "refunded" : "partly_refunded";
  await Promise.all([
    tx.rows(
      "INSERT INTO payments (order_id, kind, method, amount_paise, reference, recorded_by) VALUES ($1,'refund',$2,$3,$4,$5)",
      [id, input.method, amount, input.reference, actorId],
    ),
    tx.rows("UPDATE orders SET payment_status = $2 WHERE id = $1", [id, paymentStatus]),
    tx.rows(
      "UPDATE return_requests SET status = 'completed' WHERE order_id = $1 AND status = 'approved' AND outcome = 'refund'",
      [id],
    ),
    addEvent(tx, id, order.status, `Refund of ${formatRupees(amount)} paid`, actorId, true),
  ]);
  const text = `We have refunded ${formatRupees(amount)} for order ${order.number}. It can take a few days until your bank shows it.`;
  events.notifyUser(order.userId, {
    type: "refund_paid",
    title: "Your refund is on its way",
    body: text,
    link: customerLink(order.number),
    data: { orderNumber: order.number },
  });
  events.email(order.email, `Refund for order ${order.number}`, emailPage("Your refund is on its way", [text]));
  announce(events, order, order.status, paymentStatus);
  return order;
}

import path from "node:path";
import { type Db, db } from "../../db/pool.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { change, type Events } from "../../lib/events.js";
import { emailPage } from "../../lib/email.js";
import { toRupees } from "../../lib/format.js";
import type { SignedIn } from "../../middleware/auth.js";
import { rooms } from "../../realtime/socket.js";
import { insertReplacement, lockOrder } from "../orders/orders.service.js";
import { isReportable } from "../orders/orders.view.js";
import { getSettings } from "../settings/settings.service.js";
import { privateFolder, saveImage } from "../uploads/images.js";

export const reasonTexts = {
  damaged: "Broken, leaking or opened",
  spoiled: "Spoiled or past its date",
  wrong_item: "Not what was ordered",
  missing_item: "Missing from the parcel",
  not_as_described: "Different from its description",
};
type Report = {
  reason: keyof typeof reasonTexts;
  details: string;
  wanted: "replacement" | "refund";
  items: { itemId: string; quantity: number }[];
};

/** `where` comes from the code, never from a request. */
const load = (where: string, params: unknown[], using: Db = db) =>
  using.rows(
    `SELECT r.id, o.id AS order_id, o.number AS order_number, o.ship_name AS customer, o.user_id, r.reason, r.details, r.wanted,
            r.status, r.outcome, r.staff_note, x.number AS replacement_number, x.id AS replacement_order_id, r.created_at,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('itemId', i.id, 'name', i.product_name, 'size', i.variant_label,
                      'quantity', ri.quantity, 'variantId', i.variant_id, 'price', i.unit_price_paise)), '[]')
               FROM return_items ri JOIN order_items i ON i.id = ri.order_item_id WHERE ri.return_id = r.id) AS items,
            (SELECT coalesce(jsonb_agg(f.id ORDER BY f.created_at), '[]') FROM return_photos f WHERE f.return_id = r.id) AS photo_ids
       FROM return_requests r JOIN orders o ON o.id = r.order_id LEFT JOIN orders x ON x.id = r.replacement_order_id ${where}`,
    params,
  );
type Loaded = Awaited<ReturnType<typeof load>>[number];
const view = ({ items, ...request }: Loaded): Loaded => ({
  ...request,
  reasonText: reasonTexts[request.reason as Report["reason"]],
  // The value of the faulty packs, as a proposal for the refund.
  value: toRupees(items.reduce((sum: number, item: { price: number; quantity: number }) => sum + item.price * item.quantity, 0)),
  items: items.map(({ price: _price, ...item }: Loaded) => item),
});
const customerView = (request: Loaded) => {
  const { userId: _user, customer: _customer, orderId: _order, replacementOrderId: _replacement, photoIds, ...rest } = view(request);
  return { ...rest, photoCount: photoIds.length as number };
};

export async function report(user: SignedIn, number: string, input: Report) {
  const settings = await getSettings();
  const id = await change(async (tx, events) => {
    const order = await lockOrder(tx, "number", number, user.id);
    if (!isReportable(order, settings))
      throw conflict(
        "TOO_LATE",
        `Problems can be reported within ${settings.reportHours} hours after delivery. Please contact us.`,
      );
    const earlier = await tx.rows<{ orderItemId: string; quantity: number }>(
      `SELECT ri.order_item_id, sum(ri.quantity) AS quantity FROM return_items ri JOIN return_requests r ON r.id = ri.return_id
        WHERE r.order_id = $1 AND r.status <> 'rejected' GROUP BY 1`,
      [order.id],
    );
    for (const { itemId, quantity } of input.items) {
      const item = order.items.find((line) => line.id === itemId);
      if (!item) throw badRequest("UNKNOWN_ITEM", "This product is not part of the order.");
      const reported = earlier.find(({ orderItemId }) => orderItemId === itemId)?.quantity ?? 0;
      if (quantity > item.quantity - reported)
        throw badRequest("TOO_MANY", `You can report at most ${item.quantity - reported} of ${item.productName}.`);
    }
    const request = await tx.one<{ id: string }>(
      "INSERT INTO return_requests (order_id, reason, details, wanted) VALUES ($1,$2,$3,$4) RETURNING id",
      [order.id, input.reason, input.details, input.wanted],
    );
    await tx.rows(
      "INSERT INTO return_items (return_id, order_item_id, quantity) SELECT $1, * FROM unnest($2::uuid[], $3::int[])",
      [request!.id, input.items.map(({ itemId }) => itemId), input.items.map(({ quantity }) => quantity)],
    );
    events.notifyStaff({
      type: "return_requested",
      title: `Problem with order ${order.number}`,
      body: `${reasonTexts[input.reason]}. The customer wants a ${input.wanted}.`,
      link: `/returns/${request!.id}`,
    });
    // The admin panel counts open reports, and the customer may have the order open elsewhere.
    const payload = { number: order.number, status: order.status, paymentStatus: order.paymentStatus };
    events.emit(rooms.staff, "order:updated", payload);
    events.emit(rooms.user(user.id), "order:updated", payload);
    return request!.id;
  });
  return customerView((await load("WHERE r.id = $1", [id]))[0]!);
}

export const ofUser = async (userId: string) =>
  (await load("WHERE o.user_id = $1 ORDER BY r.created_at DESC LIMIT 100", [userId])).map(customerView);

const maxPhotos = 5;
export async function addPhotos(userId: string, id: string, pictures: Buffer[]) {
  const [request] = await load("WHERE r.id = $1 AND o.user_id = $2", [id, userId]);
  if (!request) throw notFound("This report");
  if (request.status !== "requested") throw conflict("ALREADY_DECIDED", "We have already answered this report.");
  if (request.photoIds.length + pictures.length > maxPhotos)
    throw badRequest("TOO_MANY_PHOTOS", `You can add up to ${maxPhotos} photos.`);
  const files = await Promise.all(pictures.map((picture) => saveImage(picture, privateFolder, 1600)));
  await db.rows("INSERT INTO return_photos (return_id, file) SELECT $1, * FROM unnest($2::text[])", [id, files]);
  return customerView((await load("WHERE r.id = $1", [id]))[0]!);
}

export async function photoFile(photoId: string) {
  const photo = await db.one<{ file: string }>("SELECT file FROM return_photos WHERE id = $1", [photoId]);
  if (!photo) throw notFound("This photo");
  return path.join(privateFolder, photo.file);
}

// ── Staff ──
export async function list(status: string | undefined, page: number, limit: number) {
  const where = "WHERE ($1::text IS NULL OR r.status = $1)";
  const [items, count] = await Promise.all([
    load(`${where} ORDER BY r.created_at DESC LIMIT $2 OFFSET $3`, [status ?? null, limit, (page - 1) * limit]),
    db.one<{ count: number }>(`SELECT count(*) FROM return_requests r ${where}`, [status ?? null]),
  ]);
  return { items: items.map(view), total: count!.count };
}
export async function one(id: string) {
  const [request] = await load("WHERE r.id = $1", [id]);
  if (!request) throw notFound("This report");
  return view(request);
}

/** Refund: the order waits for a refund, which staff records on the order. Replacement: a free order is made at once. */
export async function decide(
  tx: Db,
  events: Events,
  id: string,
  input: { decision: "replacement" | "refund" | "reject"; note: string | null },
  actorId: string,
) {
  const found = await tx.one<{ orderId: string }>("SELECT order_id FROM return_requests WHERE id = $1", [id]);
  if (!found) throw notFound("This report");
  const order = await lockOrder(tx, "id", found.orderId);
  const [request] = await load("WHERE r.id = $1", [id], tx);
  if (request!.status !== "requested") throw conflict("ALREADY_DECIDED", "This report was already decided.");

  let text: string;
  let status = "approved";
  let replacementId: string | null = null;
  if (input.decision === "reject") {
    if (!input.note) throw badRequest("REASON_NEEDED", "Please enter a reason. The customer will see it.");
    status = "rejected";
    text = `We cannot replace or refund it: ${input.note}`;
  } else if (input.decision === "refund") {
    if (order.paymentStatus === "refunded" || order.paymentMethod === "none")
      throw conflict("NOTHING_TO_REFUND", "Nothing is left to refund for this order. Send a replacement instead.");
    await tx.rows("UPDATE orders SET payment_status = 'refund_due' WHERE id = $1", [order.id]);
    text = "We refund the money. It takes 5 to 7 working days to reach you.";
  } else {
    const replacement = await insertReplacement(
      tx,
      events,
      order,
      Object.values(
        // The same pack can only be on one line, but adding up is safe in any case.
        (request!.items as { variantId: string; quantity: number }[]).reduce<Record<string, { variantId: string; quantity: number }>>(
          (sum, { variantId, quantity }) => ({
            ...sum,
            [variantId]: { variantId, quantity: (sum[variantId]?.quantity ?? 0) + quantity },
          }),
          {},
        ),
      ),
      actorId,
    );
    replacementId = replacement.id;
    status = "completed";
    text = `We send you a replacement free of charge. Its order number is ${replacement.number}.`;
  }

  await tx.rows(
    "UPDATE return_requests SET status = $2, outcome = $3, staff_note = $4, replacement_order_id = $5 WHERE id = $1",
    [id, status, input.decision === "reject" ? null : input.decision, input.note, replacementId],
  );
  const title = input.decision === "reject" ? `About your report for ${order.number}` : "We put it right";
  events.notifyUser(order.userId, {
    type: "return_decided",
    title,
    body: text,
    link: `/account/orders/${order.number}`,
    data: { orderNumber: order.number },
  });
  events.email(order.email, `${title}: order ${order.number}`, emailPage(title, [`Order ${order.number}: ${text}`]));
  const payload = {
    number: order.number,
    status: order.status,
    paymentStatus: input.decision === "refund" ? "refund_due" : order.paymentStatus,
  };
  events.emit(rooms.staff, "order:updated", payload);
  if (order.userId) events.emit(rooms.user(order.userId), "order:updated", payload);
}

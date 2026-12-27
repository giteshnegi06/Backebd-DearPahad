import type { Db, Row } from "../../db/pool.js";
import { addWorkingDays, imageUrl, toRupees } from "../../lib/format.js";
import type { Settings } from "../settings/settings.service.js";

export type OrderStatus =
  | "pending_payment"
  | "confirmed"
  | "packed"
  | "on_the_way"
  | "out_for_delivery"
  | "delivered"
  | "cancelled"
  | "returned";
export type PaymentMethod = "cod" | "upi" | "card" | "netbanking" | "none";

/** The steps and their names are the ones on the shop's Track Order page. */
export const statusTitles: Record<OrderStatus, string> = {
  pending_payment: "Waiting for payment",
  confirmed: "Order confirmed",
  packed: "Packed",
  on_the_way: "On the way",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  cancelled: "Cancelled",
  returned: "Returned to us",
};
const steps = ["confirmed", "packed", "on_the_way", "out_for_delivery", "delivered"] as const;
/** The parcel has not left yet, so it can be cancelled and its address corrected. */
export const beforeShipping: OrderStatus[] = ["pending_payment", "confirmed", "packed"];

export type OrderItemRow = {
  id: string;
  variantId: string;
  productName: string;
  productSlug: string;
  variantLabel: string;
  sku: string;
  image: string | null;
  unitPricePaise: number;
  originalUnitPricePaise: number | null;
  quantity: number;
  allocated: number;
  kind: "in_stock" | "backorder" | "preorder";
  expectedDate: string | null;
};
export type OrderRow = Row & {
  id: string;
  number: string;
  userId: string | null;
  email: string;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  paymentStatus: string;
  subtotalPaise: number;
  shippingPaise: number;
  totalPaise: number;
  createdAt: string;
  shippedAt: string | null;
  deliveredAt: string | null;
  isRemote: boolean;
  items: OrderItemRow[];
  events: { status: OrderStatus; note: string | null; isInternal: boolean; actor: string | null; createdAt: string }[];
};

/** `where` comes from the code, never from a request. */
export const loadOrders = (db: Db, where: string, params: unknown[]) =>
  db.rows<OrderRow>(
    `SELECT o.*,
       (SELECT coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'variantId', i.variant_id, 'productName', i.product_name,
                 'productSlug', i.product_slug, 'variantLabel', i.variant_label, 'sku', i.sku, 'image', i.image,
                 'unitPricePaise', i.unit_price_paise, 'originalUnitPricePaise', i.original_unit_price_paise,
                 'quantity', i.quantity, 'allocated', i.allocated, 'kind', i.kind, 'expectedDate', i.expected_date)
                 ORDER BY i.product_name, i.unit_price_paise), '[]')
          FROM order_items i WHERE i.order_id = o.id) AS items,
       (SELECT coalesce(jsonb_agg(jsonb_build_object('status', e.status, 'note', e.note, 'isInternal', e.is_internal,
                 'actor', u.name, 'createdAt', e.created_at) ORDER BY e.created_at), '[]')
          FROM order_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.order_id = o.id) AS events
     FROM orders o ${where}`,
    params,
  );

const iso = (value: string) => new Date(value).toISOString();
const isWaiting = (order: OrderRow, item: OrderItemRow) =>
  (order.status === "pending_payment" || order.status === "confirmed") && item.allocated < item.quantity;

/** Expected delivery days. Null while the order waits for stock without a known date. */
export function deliveryEstimate(order: OrderRow, settings: Settings) {
  if (["delivered", "cancelled", "returned"].includes(order.status)) return null;
  const [min, max] = order.isRemote
    ? [settings.remoteDeliveryDaysMin, settings.remoteDeliveryDaysMax]
    : [settings.deliveryDaysMin, settings.deliveryDaysMax];
  if (order.shippedAt)
    return { from: addWorkingDays(new Date(order.shippedAt), min), to: addWorkingDays(new Date(order.shippedAt), max) };
  const waiting = order.items.filter((item) => isWaiting(order, item));
  if (waiting.some(({ expectedDate }) => !expectedDate)) return null;
  const start = Math.max(
    Date.parse(order.confirmedAt ?? order.createdAt),
    ...waiting.map(({ expectedDate }) => Date.parse(expectedDate!)),
  );
  return {
    from: addWorkingDays(new Date(start), min + (waiting.length ? 0 : 1)),
    to: addWorkingDays(new Date(start), max + settings.dispatchDays),
  };
}

const timeline = (order: OrderRow) => {
  const reached = new Map(order.events.filter((e) => !e.isInternal).map((e) => [e.status, iso(e.createdAt)]));
  const current = steps.indexOf(order.status as (typeof steps)[number]);
  return steps.map((status, index) => ({
    status,
    title: statusTitles[status],
    done: current >= index,
    at: current >= index ? (reached.get(status) ?? null) : null,
  }));
};

const itemView = (order: OrderRow) => (item: OrderItemRow) => ({
  id: item.id,
  slug: item.productSlug,
  name: item.productName,
  size: item.variantLabel,
  sku: item.sku,
  image: imageUrl(item.image),
  price: toRupees(item.unitPricePaise),
  originalPrice: item.originalUnitPricePaise === null ? null : toRupees(item.originalUnitPricePaise),
  quantity: item.quantity,
  lineTotal: toRupees(item.unitPricePaise * item.quantity),
  kind: item.kind,
  waiting: isWaiting(order, item) ? item.quantity - item.allocated : 0,
  expectedDate: isWaiting(order, item) ? item.expectedDate : null,
});

/** What the customer sees. */
export const orderView = (order: OrderRow, settings: Settings) => ({
  number: order.number,
  status: order.status,
  statusTitle: statusTitles[order.status],
  paymentMethod: order.paymentMethod,
  paymentStatus: order.paymentStatus,
  isReplacement: Boolean(order.replacementFor),
  items: order.items.map(itemView(order)),
  subtotal: toRupees(order.subtotalPaise),
  shipping: toRupees(order.shippingPaise),
  total: toRupees(order.totalPaise),
  email: order.email || null,
  address: {
    name: order.shipName,
    phone: order.shipPhone,
    line1: order.shipLine1,
    line2: order.shipLine2,
    landmark: order.shipLandmark,
    city: order.shipCity,
    state: order.shipState,
    pincode: order.shipPincode,
  },
  customerNote: order.customerNote,
  courier: order.courier,
  trackingNumber: order.trackingNumber,
  trackingUrl: order.trackingUrl,
  timeline: timeline(order),
  estimatedDelivery: deliveryEstimate(order, settings),
  payBefore: order.status === "pending_payment" ? order.holdExpiresAt : null,
  cancelReason: order.cancelReason,
  canCancel: beforeShipping.includes(order.status),
  canChangeAddress: beforeShipping.includes(order.status),
  canReportProblem: isReportable(order, settings),
  createdAt: order.createdAt,
  deliveredAt: order.deliveredAt,
});

export const isReportable = (order: OrderRow, settings: Settings) =>
  order.status === "delivered" &&
  Date.now() - Date.parse(order.deliveredAt!) <= settings.reportHours * 3_600_000;

/** For the public tracking page: nothing about the person or the address. */
export const trackingView = (order: OrderRow, settings: Settings) => {
  const { number, status, statusTitle, courier, trackingNumber, trackingUrl, timeline, estimatedDelivery, createdAt, items } =
    orderView(order, settings);
  return {
    number,
    status,
    statusTitle,
    courier,
    trackingNumber,
    trackingUrl,
    timeline,
    estimatedDelivery,
    createdAt,
    items: items.map(({ name, size, quantity, image, waiting, expectedDate }) => ({
      name,
      size,
      quantity,
      image,
      waiting,
      expectedDate,
    })),
  };
};

/** What staff sees. */
export const adminOrderView = (order: OrderRow, settings: Settings) => ({
  id: order.id,
  userId: order.userId,
  ...orderView(order, settings),
  staffNote: order.staffNote,
  canPack: order.status === "confirmed" && order.items.every((item) => !isWaiting(order, item)),
  events: order.events.map((event) => ({ ...event, createdAt: iso(event.createdAt), title: statusTitles[event.status] })),
});

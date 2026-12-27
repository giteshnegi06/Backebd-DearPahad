import { z } from "zod";
import { optionalText, phone, pincode, text, uuid } from "../../lib/schemas.js";
import { availability } from "../catalog/catalog.schemas.js";

export const addressInput = z.object({
  name: text(80, 2).meta({ example: "Asha Rawat" }),
  phone,
  line1: text(200, 3).meta({ example: "12 Rajpur Road" }),
  line2: optionalText(200),
  landmark: optionalText(120),
  city: text(80, 2).meta({ example: "Dehradun" }),
  state: text(60, 2).meta({ example: "Uttarakhand" }),
  pincode,
});
export type AddressInput = z.output<typeof addressInput>;
const address = z.object({
  name: z.string(),
  phone: z.string(),
  line1: z.string(),
  line2: z.string().nullable(),
  landmark: z.string().nullable(),
  city: z.string(),
  state: z.string(),
  pincode: z.string(),
});

export const orderStatus = z.enum([
  "pending_payment",
  "confirmed",
  "packed",
  "on_the_way",
  "out_for_delivery",
  "delivered",
  "cancelled",
  "returned",
]);
const range = z.object({ from: z.string(), to: z.string() }).nullable();
const timeline = z.array(
  z.object({ status: z.string(), title: z.string(), done: z.boolean(), at: z.string().nullable() }),
);

export const cart = z.object({
  lines: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      image: z.string().nullable(),
      size: z.string(),
      sku: z.string(),
      quantity: z.number(),
      price: z.number(),
      originalPrice: z.number().nullable(),
      lineTotal: z.number(),
      availability,
      problem: z.string().nullable(),
      waitsForStock: z.boolean(),
    }),
  ),
  removed: z.array(z.object({ slug: z.string(), size: z.string(), quantity: z.number() })).describe("No longer sold"),
  count: z.number(),
  subtotal: z.number(),
  shipping: z.number(),
  total: z.number(),
  freeShippingFrom: z.number(),
  missingForFreeShipping: z.number(),
  canCheckout: z.boolean(),
});

export const order = z.object({
  number: z.string().meta({ example: "DP7K3M9QXA" }),
  status: orderStatus,
  statusTitle: z.string(),
  paymentMethod: z.enum(["cod", "upi", "card", "netbanking", "none"]),
  paymentStatus: z.enum(["pending", "paid", "refund_due", "partly_refunded", "refunded", "not_needed"]),
  isReplacement: z.boolean(),
  items: z.array(
    z.object({
      id: uuid,
      slug: z.string(),
      name: z.string(),
      size: z.string(),
      sku: z.string(),
      image: z.string().nullable(),
      price: z.number(),
      originalPrice: z.number().nullable(),
      quantity: z.number(),
      lineTotal: z.number(),
      kind: z.enum(["in_stock", "backorder", "preorder"]),
      waiting: z.number().describe("Packs that have not arrived in the store room yet"),
      expectedDate: z.string().nullable(),
    }),
  ),
  subtotal: z.number(),
  shipping: z.number(),
  total: z.number(),
  email: z.string().nullable(),
  address,
  customerNote: z.string().nullable(),
  courier: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  trackingUrl: z.string().nullable(),
  timeline,
  estimatedDelivery: range,
  payBefore: z.string().nullable(),
  cancelReason: z.string().nullable(),
  canCancel: z.boolean(),
  canChangeAddress: z.boolean(),
  canReportProblem: z.boolean(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
});
export const adminOrder = order.extend({
  id: uuid,
  userId: uuid.nullable(),
  staffNote: z.string().nullable(),
  canPack: z.boolean(),
  events: z.array(
    z.object({
      status: z.string(),
      title: z.string(),
      note: z.string().nullable(),
      isInternal: z.boolean(),
      actor: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
});
export const tracking = z.object({
  number: z.string(),
  status: orderStatus,
  statusTitle: z.string(),
  courier: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  trackingUrl: z.string().nullable(),
  timeline,
  estimatedDelivery: range,
  createdAt: z.string(),
  items: z.array(
    z.object({
      name: z.string(),
      size: z.string(),
      quantity: z.number(),
      image: z.string().nullable(),
      waiting: z.number(),
      expectedDate: z.string().nullable(),
    }),
  ),
});

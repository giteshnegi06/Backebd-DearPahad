import request from "supertest";
import { expect } from "vitest";
import { createApp } from "../src/app.js";
import { db } from "../src/db/pool.js";

export { db };
export const app = createApp();
export const base = "/api/v1";

type Method = "get" | "post" | "put" | "patch" | "delete";
export type Caller = ReturnType<typeof caller>;
/** Sends requests as one person. */
export const caller = (token?: string) => {
  const call = (method: Method) => (path: string, body?: object, headers: Record<string, string> = {}) => {
    const sent = request(app)[method](base + path).set(headers);
    if (token) sent.set("Authorization", `Bearer ${token}`);
    return body ? sent.send(body) : sent;
  };
  return { get: call("get"), post: call("post"), put: call("put"), patch: call("patch"), delete: call("delete"), token };
};
export const guest = caller();

let count = 0;
export const password = "mountain42air";
export async function newCustomer(name = "Asha Rawat") {
  const email = `customer${++count}@test.example`;
  const start = await guest.post("/auth/signup", { name, email, password });
  expect(start.status).toBe(201);
  const done = await guest.post("/auth/verify-email", { verificationId: start.body.data.verificationId, otp: "1234" });
  expect(done.status).toBe(201);
  return Object.assign(caller(done.body.data.accessToken), {
    id: done.body.data.user.id as string,
    email,
    cookie: done.headers["set-cookie"]![0]!.split(";")[0]!,
  });
}
export async function adminLogin() {
  const answer = await guest.post("/admin/auth/login", { login: "admin@test.example", password: "admin-password-1" });
  expect(answer.status).toBe(200);
  return caller(answer.body.data.accessToken);
}

export const address = {
  name: "Asha Rawat",
  phone: "+91 98765 43210",
  line1: "12 Rajpur Road",
  city: "Dehradun",
  state: "Uttarakhand",
  pincode: "248001",
};
export const line = (slug: string, size: string, quantity = 1) => ({ slug, size, quantity });
export const orderOf = (items: object[], more: object = {}) => ({ items, address, paymentMethod: "cod", ...more });

export async function stockOf(sku: string) {
  const row = await db.one(
    "SELECT i.*, v.id FROM inventory i JOIN variants v ON v.id = i.variant_id WHERE v.sku = $1",
    [sku],
  );
  return row as { id: string; onHand: number; reserved: number; waiting: number; salePolicy: string };
}
/** Counts the stock of a pack size, as staff would. */
export async function setStock(admin: Caller, sku: string, quantity: number, settings?: object) {
  const { id } = await stockOf(sku);
  const answer = await admin.post("/admin/inventory/changes", { changes: [{ variantId: id, type: "correction", quantity }] });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  if (settings) {
    const saved = await admin.put(`/admin/inventory/${id}/settings`, { lowStockThreshold: 2, ...settings });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  }
  return id;
}
export const orderId = async (number: string) => (await db.one<{ id: string }>("SELECT id FROM orders WHERE number = $1", [number]))!.id;
export const move = (admin: Caller, id: string, status: string, more: object = {}) =>
  admin.post(`/admin/orders/${id}/status`, { status, ...more });

/** Stock numbers and the orders behind them always have to agree. */
export async function checkBooks() {
  const wrong = await db.rows(
    `SELECT v.sku, i.on_hand, i.reserved, i.waiting, x.reserved AS orders_reserved, x.waiting AS orders_waiting, m.total AS history
       FROM inventory i JOIN variants v ON v.id = i.variant_id
       CROSS JOIN LATERAL (SELECT coalesce(sum(oi.allocated) FILTER (WHERE o.status IN ('pending_payment','confirmed','packed')), 0)::int AS reserved,
            coalesce(sum(oi.quantity - oi.allocated) FILTER (WHERE o.status IN ('pending_payment','confirmed','packed')), 0)::int AS waiting
            FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.variant_id = i.variant_id) x
       CROSS JOIN LATERAL (SELECT coalesce(sum(quantity), 0)::int AS total FROM stock_movements WHERE variant_id = i.variant_id) m
      WHERE i.reserved <> x.reserved OR i.waiting <> x.waiting OR i.on_hand <> m.total`,
  );
  expect(wrong).toEqual([]);
}

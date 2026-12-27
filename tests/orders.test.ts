import sharp from "sharp";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { cancelUnpaidOrders } from "../src/modules/orders/orders.service.js";
import {
  address, adminLogin, app, base, type Caller, checkBooks, db, guest, line, move, newCustomer, orderId, orderOf, setStock, stockOf,
} from "./helpers.js";

let admin: Caller;
beforeAll(async () => {
  admin = await adminLogin();
});
const place = async (customer: Caller, ...items: object[]) => {
  const answer = await customer.post("/orders", orderOf(items));
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return { ...answer.body.data, id: await orderId(answer.body.data.number) };
};

describe("placing an order", () => {
  it("reserves stock, empties the cart and tells everyone", async () => {
    const customer = await newCustomer();
    await customer.put("/cart/items", line("walnuts", "500g", 2));
    const before = await stockOf("DP-WAL-500G");
    const order = await place(customer, line("walnuts", "500g", 2));
    expect(order).toMatchObject({ status: "confirmed", paymentStatus: "pending", subtotal: 1796, shipping: 99, total: 1895, canCancel: true });
    expect(order.number).toMatch(/^DP[2-9A-Z]{8}$/);
    expect(order.estimatedDelivery.from < order.estimatedDelivery.to).toBe(true);
    expect((await stockOf("DP-WAL-500G")).reserved).toBe(before.reserved + 2);
    expect((await customer.get("/cart")).body.data.count).toBe(0);
    expect((await customer.get("/notifications")).body.data[0]).toMatchObject({ type: "order_confirmed", readAt: null });
    expect((await admin.get("/admin/notifications")).body.data[0].title).toContain(order.number);
    expect(await db.one("SELECT status FROM email_outbox WHERE subject LIKE $1", [`%${order.number}%`])).toEqual({ status: "skipped" });
  });

  it("uses its own prices and notices changed ones", async () => {
    const customer = await newCustomer();
    const body = orderOf([{ ...line("apricot-oil", "100ml"), price: 1 }], { expectedTotal: 1 });
    const answer = await customer.post("/orders", body);
    expect([answer.status, answer.body.error.code, answer.body.error.details.total]).toEqual([409, "PRICE_CHANGED", 674]);
    expect((await customer.post("/orders", { ...body, expectedTotal: 674 })).status).toBe(201);
  });

  it("makes one order out of repeated requests", async () => {
    const customer = await newCustomer();
    await setStock(admin, "DP-GHE-900ML", 1, { salePolicy: "deny" });
    const send = () => customer.post("/orders", orderOf([line("a2-gir-cow-ghee", "900ml")]), { "Idempotency-Key": "checkout-1" });
    const answers = await Promise.all([send(), send(), send(), send()]);
    answers.push(await send());
    expect(answers.map(({ status }) => status)).toEqual(Array(5).fill(201));
    expect(new Set(answers.map(({ body }) => body.data.number)).size).toBe(1);
    // The same key of someone else is another order.
    const other = await newCustomer();
    expect((await other.post("/orders", orderOf([line("walnuts", "250g")]), { "Idempotency-Key": "checkout-1" })).status).toBe(201);
  });

  it("refuses what cannot be ordered", async () => {
    const customer = await newCustomer();
    const code = async (body: object) => (await customer.post("/orders", body)).body.error.code;
    expect(await code(orderOf([]))).toBe("VALIDATION_ERROR");
    expect(await code(orderOf([line("almonds", "250g")]))).toBe("NOT_FOR_SALE");
    expect(await code(orderOf([line("walnuts", "9kg")]))).toBe("NOT_FOR_SALE");
    expect(await code(orderOf([line("walnuts", "250g", -1)]))).toBe("VALIDATION_ERROR");
    expect(await code(orderOf([line("walnuts", "250g")], { paymentMethod: "upi" }))).toBe("PAYMENT_METHOD_UNAVAILABLE");
    expect(await code(orderOf([line("walnuts", "250g")], { address: { ...address, phone: "123" } }))).toBe("VALIDATION_ERROR");
    await admin.put("/admin/delivery-rules", { prefix: "999", label: "Test", isServiceable: false });
    expect(await code(orderOf([line("walnuts", "250g")], { address: { ...address, pincode: "999001" } }))).toBe("PIN_NOT_SERVICEABLE");
    const stranger = await newCustomer();
    const saved = (await stranger.post("/account/addresses", address)).body.data[0];
    expect(await code({ items: [line("walnuts", "250g")], addressId: saved.id, paymentMethod: "cod" })).toBe("NOT_FOUND");
    expect((await guest.post("/orders", orderOf([line("walnuts", "250g")], { email: "g@test.example" }))).status).toBe(401);
    await checkBooks();
  });

  it("lets guests order when the shop allows it", async () => {
    await admin.patch("/admin/settings", { guestCheckout: true });
    const body = orderOf([line("walnuts", "250g")]);
    expect((await guest.post("/orders", body)).body.error.code).toBe("EMAIL_NEEDED");
    const answer = await guest.post("/orders", { ...body, email: "guest@test.example" });
    expect(answer.status).toBe(201);
    await admin.patch("/admin/settings", { guestCheckout: false });
    const settings = (await admin.get("/admin/settings")).body.data;
    expect(settings).toMatchObject({ freeShippingFrom: 1999, shippingFee: 99, guestCheckout: false });
  });

  it("keeps other people's orders private", async () => {
    const [a, b] = [await newCustomer(), await newCustomer()];
    const { number } = await place(a, line("walnuts", "250g"));
    expect((await b.get(`/orders/${number}`)).status).toBe(404);
    expect((await b.post(`/orders/${number}/cancel`, {})).status).toBe(404);
    expect((await b.put(`/orders/${number}/address`, address)).status).toBe(404);
    expect((await b.get("/orders")).body.data).toEqual([]);
    expect((await a.get(`/orders/${number.toLowerCase()}`)).status).toBe(200);
  });
});

describe("the way of a parcel", () => {
  it("goes from confirmed to delivered and is paid on delivery", async () => {
    const customer = await newCustomer();
    const { id, number } = await place(customer, line("kodo-millet-flour", "1kg", 3));
    const before = await stockOf("DP-KOD-1KG");
    expect((await move(admin, id, "delivered")).body.error.code).toBe("WRONG_STATUS");
    expect((await move(admin, id, "packed")).status).toBe(200);
    const sent = await move(admin, id, "on_the_way", { courier: "Delhivery", trackingNumber: "DL123", trackingUrl: "https://courier.example/DL123" });
    expect(sent.status).toBe(200);
    expect((await move(admin, id, "on_the_way")).status).toBe(409);
    const after = await stockOf("DP-KOD-1KG");
    expect([after.onHand, after.reserved]).toEqual([before.onHand - 3, before.reserved - 3]);
    await move(admin, id, "out_for_delivery");
    // Nobody at home: back on the way. The stock must not be taken twice.
    expect((await move(admin, id, "on_the_way")).status).toBe(200);
    expect((await stockOf("DP-KOD-1KG")).onHand).toBe(after.onHand);
    await move(admin, id, "out_for_delivery");
    const done = await move(admin, id, "delivered");
    expect(done.body.data).toMatchObject({ status: "delivered", paymentStatus: "paid", payments: [{ kind: "payment", method: "cod", amount: 2694 }] });

    const track = await guest.post("/orders/track", { orderNumber: number.toLowerCase(), phone: "09876543210" });
    expect(track.body.data.timeline.every((step: { done: boolean; at: string }) => step.done && step.at)).toBe(true);
    expect(JSON.stringify(track.body)).not.toMatch(/Rajpur|Asha|98765|test\.example/);
    expect((await guest.post("/orders/track", { orderNumber: number, phone: "9876543211" })).status).toBe(404);
    expect((await customer.post(`/orders/${number}/cancel`, {})).body.error.code).toBe("CANNOT_CANCEL");
    await checkBooks();
  });

  it("can be cancelled and corrected until it leaves", async () => {
    const customer = await newCustomer();
    const before = await stockOf("DP-RAJ-500G");
    const { id, number } = await place(customer, line("himalayan-rajma", "500g", 4));
    await move(admin, id, "packed");
    const moved = await customer.put(`/orders/${number}/address`, { ...address, city: "Mussoorie", pincode: "248179" });
    expect(moved.body.data.address.city).toBe("Mussoorie");
    const cancelled = await customer.post(`/orders/${number}/cancel`, { reason: "Changed my mind" });
    expect(cancelled.body.data).toMatchObject({ status: "cancelled", paymentStatus: "not_needed", canCancel: false });
    expect(await stockOf("DP-RAJ-500G")).toMatchObject({ onHand: before.onHand, reserved: before.reserved });
    expect((await customer.post(`/orders/${number}/cancel`, {})).status).toBe(409);
    expect((await customer.put(`/orders/${number}/address`, address)).status).toBe(409);
    await checkBooks();
  });

  it("comes back when nobody takes it", async () => {
    const customer = await newCustomer();
    const before = await stockOf("DP-RAJ-1KG");
    const { id } = await place(customer, line("himalayan-rajma", "1kg", 2));
    await move(admin, id, "packed");
    await move(admin, id, "on_the_way");
    const back = await move(admin, id, "returned", { restock: true, note: "Address not found" });
    expect(back.body.data).toMatchObject({ status: "returned", paymentStatus: "not_needed" });
    expect((await stockOf("DP-RAJ-1KG")).onHand).toBe(before.onHand);
    await checkBooks();
  });

  it("needs a reason when staff cancels", async () => {
    const { id } = await place(await newCustomer(), line("walnuts", "250g"));
    expect((await move(admin, id, "cancelled")).body.error.code).toBe("REASON_NEEDED");
    expect((await move(admin, id, "cancelled", { note: "Out of season" })).status).toBe(200);
  });
});

describe("online payment", () => {
  beforeAll(async () => {
    await admin.patch("/admin/settings", { onlinePaymentsEnabled: true });
  });
  const upi = async (customer: Caller, ...items: object[]) => {
    const { body } = await customer.post("/orders", orderOf(items, { paymentMethod: "upi" }));
    return { ...body.data, id: await orderId(body.data.number) };
  };

  it("waits for the money, then is refunded in parts but never too much", async () => {
    const customer = await newCustomer();
    const order = await upi(customer, line("walnuts", "250g", 2));
    expect(order).toMatchObject({ status: "pending_payment", total: 997 });
    expect(order.payBefore).toBeTruthy();
    expect((await move(admin, order.id, "packed")).status).toBe(409);
    const pay = () => admin.post(`/admin/orders/${order.id}/payment`, { method: "upi", reference: "UPI-1" });
    const twice = await Promise.all([pay(), pay()]);
    expect(twice.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await customer.get(`/orders/${order.number}`)).body.data).toMatchObject({ status: "confirmed", paymentStatus: "paid" });
    const refund = (amount: number) => admin.post(`/admin/orders/${order.id}/refund`, { amount, method: "upi", reference: "REF-1" });
    expect((await refund(100)).body.error.code).toBe("WRONG_STATUS");
    await customer.post(`/orders/${order.number}/cancel`, {});
    expect((await customer.get(`/orders/${order.number}`)).body.data.paymentStatus).toBe("refund_due");
    expect((await refund(997.01)).body.error.code).toBe("REFUND_TOO_HIGH");
    expect((await refund(400)).body.data.paymentStatus).toBe("partly_refunded");
    const both = await Promise.all([refund(597), refund(597)]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await customer.get(`/orders/${order.number}`)).body.data.paymentStatus).toBe("refunded");
  });

  it("gives the stock back when nobody pays", async () => {
    const before = await stockOf("DP-WAL-1KG");
    const order = await upi(await newCustomer(), line("walnuts", "1kg", 2));
    expect(await cancelUnpaidOrders()).toBe(0);
    await db.rows("UPDATE orders SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [order.id]);
    expect(await cancelUnpaidOrders()).toBe(1);
    expect((await stockOf("DP-WAL-1KG")).reserved).toBe(before.reserved);
    expect((await admin.post(`/admin/orders/${order.id}/payment`, { method: "upi", reference: "LATE" })).status).toBe(409);
    await checkBooks();
  });
});

describe("reports of faulty products", () => {
  const delivered = async (customer: Caller, ...items: object[]) => {
    const order = await place(customer, ...items);
    for (const status of ["packed", "on_the_way", "delivered"]) await move(admin, order.id, status);
    return order;
  };
  const report = (order: { items: { id: string }[] }, quantity: number, wanted: string) => ({
    reason: "damaged", details: "The pouch was torn open.", wanted, items: [{ itemId: order.items[0]!.id, quantity }],
  });

  it("are possible for 48 hours and for what was bought", async () => {
    const customer = await newCustomer();
    const order = await delivered(customer, line("walnuts", "250g", 2));
    const send = (quantity: number) => customer.post(`/orders/${order.number}/returns`, report(order, quantity, "refund"));
    expect((await send(3)).body.error.code).toBe("TOO_MANY");
    const twice = await Promise.all([send(2), send(2)]);
    expect(twice.map(({ status }) => status).sort()).toEqual([201, 400]);
    await db.rows("UPDATE orders SET delivered_at = now() - interval '49 hours' WHERE id = $1", [order.id]);
    expect((await send(1)).body.error.code).toBe("TOO_LATE");
    const other = await newCustomer();
    expect((await other.post(`/orders/${order.number}/returns`, report(order, 1, "refund"))).status).toBe(404);
  });

  it("end in a free replacement from the shelf", async () => {
    const customer = await newCustomer();
    const order = await delivered(customer, line("apricot-oil", "200ml", 2));
    const { id } = (await customer.post(`/orders/${order.number}/returns`, report(order, 1, "replacement"))).body.data;
    await setStock(admin, "DP-APR-200ML", 0, { salePolicy: "backorder" });
    expect((await admin.post(`/admin/returns/${id}/decision`, { decision: "replacement" })).body.error.code).toBe("OUT_OF_STOCK");
    await setStock(admin, "DP-APR-200ML", 5);
    const done = await admin.post(`/admin/returns/${id}/decision`, { decision: "replacement" });
    expect(done.body.data).toMatchObject({ status: "completed", outcome: "replacement" });
    const replacement = (await customer.get(`/orders/${done.body.data.replacementNumber}`)).body.data;
    expect(replacement).toMatchObject({ total: 0, isReplacement: true, paymentStatus: "not_needed", status: "confirmed" });
    expect((await admin.post(`/admin/returns/${id}/decision`, { decision: "refund" })).body.error.code).toBe("ALREADY_DECIDED");
    await checkBooks();
  });

  it("end in a refund, with photos only staff can see", async () => {
    const customer = await newCustomer();
    const order = await delivered(customer, line("walnuts", "250g", 2));
    const { id } = (await customer.post(`/orders/${order.number}/returns`, report(order, 1, "refund"))).body.data;
    const photo = await sharp({ create: { width: 30, height: 30, channels: 3, background: "red" } }).jpeg().toBuffer();
    const upload = (who: Caller) =>
      request(app).post(`${base}/returns/${id}/photos`).set("Authorization", `Bearer ${who.token}`).attach("photos", photo, "a.jpg");
    expect((await upload(customer)).body.data.photoCount).toBe(1);
    expect((await upload(await newCustomer())).status).toBe(404);
    const seen = (await admin.get(`/admin/returns/${id}`)).body.data;
    expect(seen).toMatchObject({ value: 449, items: [{ quantity: 1 }] });
    expect((await admin.get(`/admin/returns/photos/${seen.photoIds[0]}`)).headers["content-type"]).toBe("image/webp");
    expect((await customer.get(`/admin/returns/photos/${seen.photoIds[0]}`)).status).toBe(401);
    await admin.post(`/admin/returns/${id}/decision`, { decision: "refund" });
    expect((await admin.get("/admin/orders?view=refund")).body.data.some((o: { id: string }) => o.id === order.id)).toBe(true);
    const paid = await admin.post(`/admin/orders/${order.id}/refund`, { amount: 449, method: "upi", reference: "REF-9" });
    expect(paid.body.data.paymentStatus).toBe("partly_refunded");
    expect((await customer.get("/returns")).body.data[0].status).toBe("completed");
  });
});

describe("staff tools", () => {
  it("search finds orders, products and customers", async () => {
    const customer = await newCustomer("Kamla Negi");
    const { number } = await place(customer, line("walnuts", "250g"));
    const find = async (q: string) => (await admin.get(`/admin/search?q=${encodeURIComponent(q)}`)).body.data;
    expect((await find(number.slice(2))).orders[0].number).toBe(number);
    expect((await find("dp-wal")).products[0].name).toBe("Walnuts");
    expect((await find("akhrot")).products[0].name).toBe("Walnuts");
    // A typo is forgiven, on every page with products.
    expect((await find("walnt")).products[0].name).toBe("Walnuts");
    for (const list of ["products", "inventory"]) {
      const { data } = (await admin.get(`/admin/${list}?q=walnt`)).body;
      expect(new Set(data.map((item: { name: string }) => item.name))).toEqual(new Set(["Walnuts"]));
    }
    expect((await find("kamla")).customers[0].email).toBe(customer.email);
    expect(await find("100%")).toEqual({ orders: [], products: [], customers: [] });
  });

  it("dashboard, lists and exports work", async () => {
    const { data } = (await admin.get("/admin/dashboard?days=7")).body;
    expect(data.sales.days).toHaveLength(7);
    expect(data.sales.today.orders).toBeGreaterThan(0);
    const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const list = (await admin.get(`/admin/orders?view=pack&from=${today}&to=${today}`)).body;
    expect(list.meta.total).toBe(data.orders.pack);
    expect((await admin.get("/admin/orders?to=2020-01-01")).body.data).toEqual([]);
    // A name that would be a formula in a spreadsheet.
    const customer = await newCustomer();
    await customer.post("/orders", orderOf([line("walnuts", "250g")], { address: { ...address, name: "=HYPERLINK(1)" } }));
    const csv = await admin.get("/admin/orders/export");
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text).toContain("'=HYPERLINK(1)");
    expect((await admin.get("/admin/inventory/export")).text).toContain("DP-WAL-250G");
    expect((await admin.get("/admin/customers?q=asha")).body.meta.total).toBeGreaterThan(0);
    expect((await admin.get(`/admin/customers/${customer.id}`)).body.data.orders).toHaveLength(1);
    expect((await admin.get("/admin/audit-log")).body.data[0].actor).toBe("Shop admin");
  });
});

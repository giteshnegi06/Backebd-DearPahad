import { beforeAll, describe, expect, it } from "vitest";
import { type Caller, adminLogin, checkBooks, db, line, move, newCustomer, orderId, orderOf, setStock, stockOf } from "./helpers.js";

let admin: Caller;
beforeAll(async () => {
  admin = await adminLogin();
});
const order = async (customer: Caller, ...items: object[]) => customer.post("/orders", orderOf(items));
const receive = (variantId: string, quantity: number, type = "received") =>
  admin.post("/admin/inventory/changes", { changes: [{ variantId, type, quantity }] });
const waitingOf = async (number: string) =>
  (await admin.get(`/admin/orders/${await orderId(number)}`)).body.data.items.map((item: { waiting: number }) => item.waiting);

describe("no overselling", () => {
  it("sells the last 5 packs exactly 5 times to 20 customers at once", async () => {
    await setStock(admin, "DP-WAL-1KG", 5, { salePolicy: "deny" });
    const customers = await Promise.all(Array.from({ length: 20 }, () => newCustomer()));
    const answers = await Promise.all(customers.map((customer) => order(customer, line("walnuts", "1kg"))));
    const ok = answers.filter(({ status }) => status === 201);
    expect(ok).toHaveLength(5);
    const refused = answers.find(({ status }) => status !== 201)!;
    expect(refused.body.error).toMatchObject({ code: "OUT_OF_STOCK", details: [{ slug: "walnuts", size: "1kg", available: 0 }] });
    expect(await stockOf("DP-WAL-1KG")).toMatchObject({ onHand: 5, reserved: 5, waiting: 0 });
    await checkBooks();
  });

  it("does not block itself when carts hold the same packs in another order", async () => {
    await setStock(admin, "DP-GHE-450ML", 100, { salePolicy: "deny" });
    await setStock(admin, "DP-APR-100ML", 100, { salePolicy: "deny" });
    const customers = await Promise.all(Array.from({ length: 16 }, () => newCustomer()));
    const [a, b] = [line("a2-gir-cow-ghee", "450ml"), line("apricot-oil", "100ml")];
    const answers = await Promise.all(customers.map((customer, i) => order(customer, ...(i % 2 ? [a, b] : [b, a]))));
    expect(answers.every(({ status }) => status === 201)).toBe(true);
    await checkBooks();
  });

  it("orders everything or nothing", async () => {
    await setStock(admin, "DP-RAJ-2KG", 1, { salePolicy: "deny" });
    const before = await stockOf("DP-RAJ-500G");
    const answer = await order(await newCustomer(), line("himalayan-rajma", "500g", 2), line("himalayan-rajma", "2kg", 2));
    expect(answer.status).toBe(409);
    expect((await stockOf("DP-RAJ-500G")).reserved).toBe(before.reserved);
  });
});

describe("backorder", () => {
  it("ships from the shelf first, then serves waiting orders by age", async () => {
    const id = await setStock(admin, "DP-KOD-500G", 2, { salePolicy: "backorder", expectedDate: "2099-01-10" });
    const [a, b, c] = [await newCustomer(), await newCustomer(), await newCustomer()];
    const buy = async (who: Caller, n: number) => (await order(who, line("kodo-millet-flour", "500g", n))).body.data;
    const first = await buy(a, 3);
    expect(first.items[0]).toMatchObject({ kind: "backorder", waiting: 1, expectedDate: "2099-01-10" });
    expect(first.estimatedDelivery.from > "2099-01-10").toBe(true);
    const second = await buy(b, 4);
    const third = await buy(c, 1);
    expect(await stockOf("DP-KOD-500G")).toMatchObject({ onHand: 2, reserved: 2, waiting: 6 });

    const firstId = await orderId(first.number);
    const early = await move(admin, firstId, "packed");
    expect(early.body.error).toMatchObject({ code: "WAITING_FOR_STOCK", message: "Not in stock yet: 1 × Kodo Millet Flour, 500g." });

    await receive(id, 3);
    expect([await waitingOf(first.number), await waitingOf(second.number), await waitingOf(third.number)]).toEqual([[0], [2], [1]]);
    expect((await a.get("/notifications")).body.data[0].type).toBe("order_ready");
    expect((await b.get("/notifications")).body.data[0].type).toBe("order_confirmed");
    expect((await move(admin, firstId, "packed")).status).toBe(200);
    expect((await admin.get(`/admin/inventory/${id}/waiting`)).body.data.map((o: { number: string }) => o.number)).toEqual([second.number, third.number]);

    // The second customer gives up. Their packs go to the third.
    await b.post(`/orders/${second.number}/cancel`, {});
    expect(await waitingOf(third.number)).toEqual([0]);
    expect(await stockOf("DP-KOD-500G")).toMatchObject({ onHand: 5, reserved: 4, waiting: 0 });
    await checkBooks();
  });

  it("keeps the limit, also with many customers at once", async () => {
    await setStock(admin, "DP-KOD-2KG", 0, { salePolicy: "backorder", oversellLimit: 6 });
    const customers = await Promise.all(Array.from({ length: 10 }, () => newCustomer()));
    const answers = await Promise.all(customers.map((customer) => order(customer, line("kodo-millet-flour", "2kg", 2))));
    expect(answers.filter(({ status }) => status === 201)).toHaveLength(3);
    expect((await stockOf("DP-KOD-2KG")).waiting).toBe(6);
    await checkBooks();
  });
});

describe("pre-order", () => {
  it("sells before the first pack arrives", async () => {
    const id = await setStock(admin, "DP-GHE-900ML", 0, { salePolicy: "preorder", expectedDate: "2099-03-01" });
    const customer = await newCustomer();
    const { data } = (await order(customer, line("a2-gir-cow-ghee", "900ml", 2))).body;
    expect(data.items[0]).toMatchObject({ kind: "preorder", waiting: 2, expectedDate: "2099-03-01" });
    // A new date reaches customers who already ordered.
    await admin.put(`/admin/inventory/${id}/settings`, { salePolicy: "preorder", expectedDate: "2099-04-01" });
    expect((await customer.get(`/orders/${data.number}`)).body.data.items[0].expectedDate).toBe("2099-04-01");
    expect((await admin.get("/admin/orders?view=waiting")).body.data.some((o: { number: string }) => o.number === data.number)).toBe(true);
    await receive(id, 10);
    expect(await stockOf("DP-GHE-900ML")).toMatchObject({ onHand: 10, reserved: 2, waiting: 0 });
    expect((await move(admin, await orderId(data.number), "packed")).status).toBe(200);
    await checkBooks();
  });

  it("needs a date", async () => {
    const { id } = await stockOf("DP-WAL-250G");
    expect((await admin.put(`/admin/inventory/${id}/settings`, { salePolicy: "preorder" })).status).toBe(400);
  });
});

describe("counting and losses", () => {
  it("takes broken packs from the newest orders", async () => {
    const id = await setStock(admin, "DP-APR-200ML", 5, { salePolicy: "deny" });
    const [a, b] = [await newCustomer(), await newCustomer()];
    const old = (await order(a, line("apricot-oil", "200ml", 2))).body.data;
    const fresh = (await order(b, line("apricot-oil", "200ml", 3))).body.data;
    await receive(id, 2, "damaged");
    expect([await waitingOf(old.number), await waitingOf(fresh.number)]).toEqual([[0], [2]]);
    expect(await stockOf("DP-APR-200ML")).toMatchObject({ onHand: 3, reserved: 3, waiting: 2 });
    expect((await admin.get("/admin/notifications")).body.data.some((n: { type: string }) => n.type === "stock_shortage")).toBe(true);
    // Packed parcels are safe.
    await move(admin, await orderId(old.number), "packed");
    expect((await receive(id, 2, "damaged")).body.error.code).toBe("PACKED_ORDERS");
    expect((await receive(id, 99, "expired")).body.error.code).toBe("NOT_ENOUGH_STOCK");
    await receive(id, 4);
    expect(await waitingOf(fresh.number)).toEqual([0]);
    await checkBooks();
  });

  it("changes many sizes together or none, and keeps the history", async () => {
    const [a, b] = [await stockOf("DP-WAL-250G"), await stockOf("DP-WAL-500G")];
    const send = (second: object) =>
      admin.post("/admin/inventory/changes", {
        changes: [{ variantId: a.id, type: "received", quantity: 7, note: "Batch 12" }, { variantId: b.id, type: "damaged", quantity: 1, ...second }],
      });
    expect((await send({ quantity: 100_000 })).status).toBe(409);
    expect((await stockOf("DP-WAL-250G")).onHand).toBe(a.onHand);
    expect((await send({})).status).toBe(200);
    const { data } = (await admin.get(`/admin/inventory/movements?variantId=${a.id}`)).body;
    expect(data[0]).toMatchObject({ type: "received", quantity: 7, onHandAfter: a.onHand + 7, note: "Batch 12", actor: "Shop admin" });
    expect((await receive(a.id, 0)).status).toBe(400);
  });

  it("stays correct when everything happens at once", async () => {
    const id = await setStock(admin, "DP-RAJ-1KG", 10, { salePolicy: "backorder" });
    const customers = await Promise.all(Array.from({ length: 12 }, () => newCustomer()));
    const placed = await Promise.all(customers.map((c) => order(c, line("himalayan-rajma", "1kg", 2))));
    await Promise.all([
      ...placed.slice(0, 6).map(({ body }, i) => customers[i]!.post(`/orders/${body.data.number}/cancel`, {})),
      ...placed.slice(6).map(async ({ body }) => move(admin, await orderId(body.data.number), "packed")),
      receive(id, 5),
      receive(id, 1, "damaged"),
      ...customers.slice(0, 4).map((c) => order(c, line("himalayan-rajma", "1kg", 1))),
      receive(id, 4),
    ]);
    await checkBooks();
    expect((await stockOf("DP-RAJ-1KG")).onHand).toBe(18);
  });
});

describe("warnings", () => {
  it("tell staff about low stock and customers about products that are back", async () => {
    const id = await setStock(admin, "DP-WAL-250G", 4, { salePolicy: "deny", lowStockThreshold: 3 });
    const customer = await newCustomer();
    const alert = () => customer.put("/stock-alerts", { slug: "walnuts", size: "250g" });
    expect((await alert()).body.error.code).toBe("IN_STOCK");
    const titles = async () => (await admin.get("/admin/notifications?limit=5")).body.data.map((n: { title: string }) => n.title);
    await order(customer, line("walnuts", "250g", 1));
    expect(await titles()).toContain("Low stock: Walnuts, 250g");
    await order(customer, line("walnuts", "250g", 3));
    expect(await titles()).toContain("Sold out: Walnuts, 250g");
    expect((await alert()).status).toBe(200);
    await receive(id, 5);
    const mine = (await customer.get("/notifications")).body.data[0];
    expect(mine).toMatchObject({ type: "back_in_stock", link: "/shop/walnuts" });
    expect(await db.one("SELECT 1 FROM stock_alerts WHERE user_id = $1", [customer.id])).toBeUndefined();
  });

  it("filters the stock list", async () => {
    await setStock(admin, "DP-WAL-500G", 0, { salePolicy: "deny" });
    const { data, meta } = (await admin.get("/admin/inventory?view=out")).body;
    expect(data.some(({ sku }: { sku: string }) => sku === "DP-WAL-500G")).toBe(true);
    expect(meta.counts.out).toBe(data.length);
    expect((await admin.get("/admin/inventory?q=dp-wal")).body.data).toHaveLength(3);
  });
});

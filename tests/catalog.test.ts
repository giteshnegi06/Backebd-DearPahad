import sharp from "sharp";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { openApi } from "../src/lib/openapi.js";
import { adminLogin, app, base, type Caller, checkBooks, db, guest, line, newCustomer, orderOf, setStock, stockOf } from "./helpers.js";

let admin: Caller;
beforeAll(async () => {
  admin = await adminLogin();
});
const slugs = async (query: string) =>
  (await guest.get(`/products?${query}`)).body.data.map(({ slug }: { slug: string }) => slug) as string[];

describe("shop catalogue", () => {
  it("shows the products of the website, without paused ones", async () => {
    expect(await slugs("")).toEqual(["apricot-oil", "a2-gir-cow-ghee", "walnuts", "himalayan-rajma", "kodo-millet-flour"]);
    const { data } = (await guest.get("/products/walnuts")).body;
    expect(data.sizes.map((s: { label: string; price: number; originalPrice: number }) => [s.label, s.price, s.originalPrice])).toEqual([
      ["250g", 449, 599], ["500g", 898, 1198], ["1kg", 1796, 2396],
    ]);
    expect(data.photos).toHaveLength(3);
    expect(data.sizes[0].discountPercent).toBe(25);
    expect((await guest.get("/products/almonds")).status).toBe(404);
  });

  it("filters, sorts and pages", async () => {
    expect(await slugs("category=dry-fruits")).toEqual(["walnuts"]);
    expect((await slugs("sort=price-low"))[0]).toBe("himalayan-rajma");
    expect((await slugs("sort=price-high"))[0]).toBe("a2-gir-cow-ghee");
    const page = (await guest.get("/products?limit=2&page=3")).body;
    expect([page.data.length, page.meta]).toEqual([1, { page: 3, limit: 2, total: 5, pages: 3 }]);
    expect((await guest.get("/products?sort=wrong")).status).toBe(400);
  });

  it.each([
    ["walnut", ["walnuts"]],
    ["GHEE", ["a2-gir-cow-ghee"]],
    ["gutti", ["apricot-oil"]],
    ["akhrot", ["walnuts"]],
    ["himalayan beans", ["himalayan-rajma"]],
    ["wallnut", ["walnuts"]],
    ["aprikot", ["apricot-oil"]],
    ["rajmaa", ["himalayan-rajma"]],
    ["laptop", []],
    ["almonds", []],
    ["%", ["apricot-oil", "a2-gir-cow-ghee", "walnuts", "himalayan-rajma", "kodo-millet-flour"]],
    ["'; DROP TABLE products; --", []],
  ])("finds the right products for %s", async (search, expected) => {
    expect(await slugs(`q=${encodeURIComponent(search)}`)).toEqual(expected);
  });

  it("checks delivery by PIN code", async () => {
    const check = async (pin: string) => (await guest.get(`/delivery/check?pincode=${pin}`)).body.data;
    expect(await check("110001")).toMatchObject({ isServiceable: true, isRemote: false, deliveryDaysMin: 4, deliveryDaysMax: 7 });
    expect(await check("246401")).toMatchObject({ isRemote: true, deliveryDaysMin: 7, deliveryDaysMax: 10 });
    expect((await guest.get("/delivery/check?pincode=012345")).status).toBe(400);
    // The longest start wins.
    await admin.put("/admin/delivery-rules", { prefix: "2464", label: "Chamoli", isServiceable: false });
    await admin.put("/admin/delivery-rules", { prefix: "246401", label: "Gopeshwar", codAllowed: false });
    expect((await check("246402")).isServiceable).toBe(false);
    expect(await check("246401")).toMatchObject({ isServiceable: true, codAvailable: false });
  });

  it("gives search engines what they need", async () => {
    const { seo } = (await guest.get("/products/walnuts")).body.data;
    expect(seo.canonical).toBe("http://localhost:3000/shop/walnuts");
    expect(seo.jsonLd[0].offers[0]).toMatchObject({ price: "449.00", priceCurrency: "INR", availability: "https://schema.org/InStock" });
    const map = await guest.get("/seo/sitemap.xml");
    expect(map.headers["content-type"]).toContain("xml");
    expect(map.text).toContain("<loc>http://localhost:3000/shop/walnuts</loc>");
    expect(map.text).not.toContain("almonds");
    expect((await guest.get("/seo/robots.txt")).text).toContain("Sitemap: http://localhost:3000/sitemap.xml");
  });
});

describe("cart and wishlist", () => {
  it("prices a cart and applies free shipping from ₹1999", async () => {
    const quote = async (...items: object[]) => (await guest.post("/cart/quote", { items })).body.data;
    expect(await quote(line("walnuts", "250g", 2))).toMatchObject({ subtotal: 898, shipping: 99, total: 997, missingForFreeShipping: 1101, canCheckout: true });
    expect(await quote(line("a2-gir-cow-ghee", "450ml", 3))).toMatchObject({ subtotal: 2547, shipping: 0, total: 2547 });
    expect(await quote(line("almonds", "250g"), line("walnuts", "250g"))).toMatchObject({ removed: [{ slug: "almonds" }], canCheckout: false });
    expect(await quote()).toMatchObject({ total: 0, shipping: 0, canCheckout: false });
    expect((await guest.post("/cart/quote", { items: [line("walnuts", "250g", 11)] })).status).toBe(400);
    expect((await guest.post("/cart/quote", { items: [line("walnuts", "250g"), line("walnuts", "250g")] })).status).toBe(400);
  });

  it("merges the browser's cart after signing in", async () => {
    const customer = await newCustomer();
    await customer.put("/cart/items", line("walnuts", "250g", 5));
    const merged = await customer.post("/cart/merge", { items: [line("walnuts", "250g", 2), line("apricot-oil", "100ml", 1), line("gone", "1kg", 1)] });
    expect(merged.body.data.lines.map((l: { slug: string; quantity: number }) => [l.slug, l.quantity])).toEqual([["walnuts", 5], ["apricot-oil", 1]]);
    const removed = await customer.delete("/cart/items?slug=walnuts&size=250g");
    expect(removed.body.data.count).toBe(1);
    expect((await customer.delete("/cart")).body.data.lines).toEqual([]);
  });

  it("keeps a wishlist", async () => {
    const customer = await newCustomer();
    await customer.put("/wishlist/walnuts");
    expect((await customer.put("/wishlist/walnuts")).body.data).toHaveLength(1);
    expect((await customer.put("/wishlist/unknown")).status).toBe(404);
    expect((await customer.delete("/wishlist/walnuts")).body.data).toEqual([]);
  });
});

describe("products in the admin panel", () => {
  const size = { label: "250g", sku: "dp-tea-250g", price: 299.5, originalPrice: 399, openingStock: 20 };
  const input = async () => ({
    name: "Rhododendron Tea", slug: "rhododendron-tea", localName: "Buransh Chai", status: "active", badges: ["Himalayan Origin"],
    categoryId: (await db.one<{ id: string }>("SELECT id FROM categories WHERE slug = 'herbal-products'"))!.id,
    intro: "Red tea from the hills.", sizes: [size],
  });

  it("adds, changes, renames and pauses a product", async () => {
    const body = await input();
    const added = await admin.post("/admin/products", body);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const { id, sizes } = added.body.data;
    expect(sizes[0]).toMatchObject({ sku: "DP-TEA-250G", price: 299.5, onHand: 20 });
    expect(await slugs("q=buransh")).toEqual(["rhododendron-tea"]);

    expect((await admin.post("/admin/products", body)).body.error.code).toBe("SLUG_TAKEN");
    expect((await admin.post("/admin/products", { ...body, slug: "other" })).body.error.code).toBe("SKU_TAKEN");

    // New address, one more size, another price. Stock stays.
    const changed = await admin.put(`/admin/products/${id}`, {
      ...body, slug: "buransh-tea",
      sizes: [{ ...size, id: sizes[0].id, price: 280, openingStock: 999 }, { label: "500g", sku: "DP-TEA-500G", price: 520 }],
    });
    expect(changed.body.data.sizes.map((s: { price: number; onHand: number }) => [s.price, s.onHand])).toEqual([[280, 20], [520, 0]]);
    const moved = await guest.get("/products/rhododendron-tea");
    expect([moved.status, moved.body.error]).toMatchObject([404, { code: "MOVED", details: { slug: "buransh-tea" } }]);

    // Take the first size away and add it again: its stock is still there.
    await admin.put(`/admin/products/${id}`, { ...body, slug: "buransh-tea", sizes: [{ label: "500g", sku: "DP-TEA-500G", price: 520 }] });
    expect((await guest.get("/products/buransh-tea")).body.data.sizes).toHaveLength(1);
    const back = await admin.put(`/admin/products/${id}`, { ...body, slug: "buransh-tea", sizes: [size] });
    expect(back.body.data.sizes[0]).toMatchObject({ id: sizes[0].id, onHand: 20 });

    await admin.patch(`/admin/products/${id}/status`, { status: "paused" });
    expect(await slugs("q=buransh")).toEqual([]);
    await checkBooks();
  });

  it("deletes archived products for good, but never ordered ones", async () => {
    const added = await admin.post("/admin/products", { ...(await input()), slug: "gone-tea", sizes: [{ ...size, sku: "DP-GONE-250G" }] });
    const path = `/admin/products/${added.body.data.id}`;
    expect((await admin.delete(path)).body.error.code).toBe("NOT_ARCHIVED");
    await admin.patch(`${path}/status`, { status: "archived" });
    expect((await guest.delete(path)).status).toBe(401);
    expect((await admin.delete(path)).status).toBe(200);
    expect((await admin.get(path)).status).toBe(404);
    expect((await admin.delete(path)).status).toBe(404);

    const customer = await newCustomer();
    const ordered = await customer.post("/orders", orderOf([line("himalayan-rajma", "500g")]));
    expect(ordered.status, JSON.stringify(ordered.body)).toBe(201);
    const { id } = (await db.one<{ id: string }>("SELECT id FROM products WHERE slug = 'himalayan-rajma'"))!;
    await admin.patch(`/admin/products/${id}/status`, { status: "archived" });
    expect((await admin.delete(`/admin/products/${id}`)).body.error.code).toBe("IN_ORDERS");
    await admin.patch(`/admin/products/${id}/status`, { status: "active" });
    await checkBooks();
  });

  it("does not accept bad products", async () => {
    const body = { ...(await input()), slug: "bad" };
    for (const bad of [
      { slug: "Not Good" }, { sizes: [] }, { image: "https://evil.example/x.png" }, { image: "/images/../../etc/passwd" },
      { sizes: [{ ...size, sku: "NEW-1", originalPrice: 100 }] }, { sizes: [{ ...size, sku: "NEW-1", salePolicy: "preorder" }] },
      { sizes: [size, { ...size, sku: "NEW-2" }] }, { sizes: [{ ...size, sku: "NEW-1", price: 0 }] },
    ])
      expect((await admin.post("/admin/products", { ...body, ...bad })).status, JSON.stringify(bad)).toBe(400);
    const { id } = await stockOf("DP-WAL-250G");
    expect((await admin.post("/admin/products", { ...body, sizes: [{ ...size, id }] })).body.error.code).toBe("UNKNOWN_VARIANT");
  });

  it("accepts real pictures only and serves them", async () => {
    const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#1b2e21" } }).png().toBuffer();
    const upload = (data: Buffer, name: string) =>
      request(app).post(`${base}/admin/uploads`).set("Authorization", `Bearer ${admin.token}`).attach("images", data, name);
    const good = await upload(png, "pack.png");
    expect(good.status).toBe(201);
    const { src } = good.body.data[0];
    const file = await request(app).get(new URL(src).pathname);
    expect([file.status, file.headers["content-type"]]).toEqual([200, "image/webp"]);
    expect((await upload(Buffer.from("<script>alert(1)</script>"), "pack.png")).body.error.code).toBe("NOT_AN_IMAGE");
    expect((await upload(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"), "x.svg")).status).toBe(400);
    expect((await request(app).get("/uploads/nothing.webp")).status).toBe(404);
    expect((await request(app).get("/uploads/..%2f..%2f.env")).status).toBeGreaterThanOrEqual(400);
  });

  it("protects categories that are in use", async () => {
    const { data } = (await admin.get("/admin/categories")).body;
    const ghee = data.find(({ slug }: { slug: string }) => slug === "ghee");
    expect((await admin.delete(`/admin/categories/${ghee.id}`)).body.error.code).toBe("IN_USE");
    const created = await admin.post("/admin/categories", { name: "Teas", slug: "teas" });
    const teas = created.body.data.find(({ slug }: { slug: string }) => slug === "teas");
    expect((await admin.delete(`/admin/categories/${teas.id}`)).status).toBe(200);
  });
  it("moves the products before it deletes a category", async () => {
    const { data } = (await admin.get("/admin/categories")).body;
    const bySlug = (list: { slug: string }[], slug: string): any => list.find((c) => c.slug === slug);
    const [ghee, honey] = [bySlug(data, "ghee"), bySlug(data, "honey")];
    const remove = (to: string) => admin.delete(`/admin/categories/${ghee.id}?moveTo=${to}`);
    expect((await remove(ghee.id)).body.error.code).toBe("SAME_CATEGORY");
    expect((await remove("00000000-0000-4000-8000-000000000000")).status).toBe(404);
    const products = "SELECT count(*)::int AS n FROM products";
    const before = await db.one<{ n: number }>(products);
    const after = await remove(honey.id);
    expect(after.status).toBe(200);
    expect(bySlug(after.body.data, "ghee")).toBeUndefined();
    expect(bySlug(after.body.data, "honey").productCount).toBe(honey.productCount + ghee.productCount);
    expect(await db.one(products)).toEqual(before);
  });
});

describe("availability", () => {
  const first = async () => (await guest.get("/products/walnuts")).body.data.sizes[0].availability;
  it("follows stock and sale policy at once", async () => {
    await setStock(admin, "DP-WAL-250G", 3, { salePolicy: "deny" });
    expect(await first()).toMatchObject({ status: "in_stock", maxQuantity: 3 });
    await setStock(admin, "DP-WAL-250G", 2, { salePolicy: "deny" });
    expect(await first()).toMatchObject({ status: "low_stock", message: "Only 2 left" });
    await setStock(admin, "DP-WAL-250G", 0, { salePolicy: "deny" });
    expect(await first()).toMatchObject({ status: "out_of_stock", canBuy: false, maxQuantity: 0 });
    await setStock(admin, "DP-WAL-250G", 0, { salePolicy: "backorder", expectedDate: "2099-02-15", oversellLimit: 4 });
    expect(await first()).toMatchObject({ status: "backorder", canBuy: true, maxQuantity: 4, message: "On backorder. Expected 15 February 2099" });
    await setStock(admin, "DP-WAL-250G", 0, { salePolicy: "preorder", expectedDate: "2099-02-15" });
    expect(await first()).toMatchObject({ status: "preorder", maxQuantity: 10, message: "Pre-order. Ships from 15 February 2099" });
    const { seo } = (await guest.get("/products/walnuts")).body.data;
    expect(seo.jsonLd[0].offers[0].availability).toBe("https://schema.org/PreOrder");
  });
});

describe("the API itself", () => {
  it("documents every endpoint", () => {
    const [shop, panel] = [openApi("shop"), openApi("admin")];
    expect(Object.keys(shop.paths).length).toBeGreaterThan(30);
    expect(Object.keys(panel.paths).length).toBeGreaterThan(35);
    expect(Object.keys(shop.paths).some((path) => path.startsWith("/admin"))).toBe(false);
  });
  it("serves the documentation", async () => {
    for (const path of ["/api/docs/", "/api/docs/admin/"]) expect((await request(app).get(path)).status).toBe(200);
    expect((await request(app).get("/api/docs.json")).body.info.title).toContain("Shop");
  });
  it("sends safe headers and allows known websites only", async () => {
    const answer = await guest.get("/products", undefined, { Origin: "https://evil.example" });
    expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
    expect(answer.headers["x-powered-by"]).toBeUndefined();
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
    const shop = await guest.get("/products", undefined, { Origin: "http://localhost:3000" });
    expect(shop.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  });
  it("explains broken requests without showing its inside", async () => {
    const broken = await request(app).post(`${base}/auth/login`).set("Content-Type", "application/json").send("{oops");
    expect([broken.status, broken.body.error.code]).toEqual([400, "INVALID_JSON"]);
    expect((await guest.get("/nowhere")).status).toBe(404);
    expect((await admin.get("/admin/orders/not-a-uuid")).status).toBe(400);
  });
});

import { beforeAll, describe, expect, it } from "vitest";
import { address, adminLogin, type Caller, guest, line, move, newCustomer, orderId, orderOf, setStock } from "./helpers.js";

let admin: Caller;
beforeAll(async () => {
  admin = await adminLogin();
});
const version = async () => (await guest.get("/shop-version")).body.data.version as string;
const updates = async (who: Caller, path = "/updates") => (await who.get(path)).body.data;

describe("live updates", () => {
  it("gives the shop another version after a change only", async () => {
    const first = await version();
    expect(await version()).toBe(first);
    await setStock(admin, "DP-WAL-250G", 3);
    const second = await version();
    expect(second).not.toBe(first);
    const { data } = (await admin.get("/admin/settings")).body;
    expect((await admin.patch("/admin/settings", { dispatchDays: data.dispatchDays + 1 })).status).toBe(200);
    expect(await version()).not.toBe(second);
  });

  it("shows new orders to staff, and their progress to the customer", async () => {
    const customer = await newCustomer();
    const [mine, theirs] = [await updates(customer), await updates(admin, "/admin/updates")];
    const placed = await customer.post("/orders", orderOf([line("walnuts", "500g")], { address }));
    expect(placed.status).toBe(201);
    const staff = await updates(admin, "/admin/updates");
    expect(staff.orders).not.toBe(theirs.orders);
    expect(staff.stock).not.toBe(theirs.stock);
    expect(staff.newest.id).not.toBe(theirs.newest?.id);
    expect(staff.products).toBe(theirs.products);

    const before = await updates(customer);
    expect(before.orders).not.toBe(mine.orders);
    expect((await move(admin, await orderId(placed.body.data.number), "packed")).status).toBe(200);
    expect((await updates(customer)).orders).not.toBe(before.orders);
  });

  it("answers signed-in people only", async () => {
    expect((await guest.get("/updates")).status).toBe(401);
    expect((await (await newCustomer()).get("/admin/updates")).status).toBe(401);
  });
});

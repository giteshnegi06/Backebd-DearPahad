import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { io, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSocket, stopSocket } from "../src/realtime/socket.js";
import { adminLogin, app, type Caller, line, move, newCustomer, orderId, orderOf } from "./helpers.js";

let server: Server;
let url: string;
let admin: Caller;
const open: Socket[] = [];
beforeAll(async () => {
  server = createServer(app);
  startSocket(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  admin = await adminLogin();
});
afterAll(async () => {
  open.forEach((socket) => socket.close());
  await stopSocket();
});

async function connect(auth: object) {
  const socket = io(url, { auth, transports: ["websocket"], forceNew: true, reconnection: false });
  open.push(socket);
  const events: [string, any][] = [];
  socket.onAny((name, payload) => events.push([name, payload]));
  await new Promise<void>((resolve, reject) => socket.on("connect", resolve).on("connect_error", reject));
  const until = async (name: string, test: (payload: any) => boolean = () => true) => {
    for (let i = 0; i < 100; i++) {
      const found = events.find(([event, payload]) => event === name && test(payload));
      if (found) return found[1];
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`${name} never came. Got: ${events.map(([event]) => event)}`);
  };
  return { socket, events, until };
}

describe("live events", () => {
  it("lets nobody in without a valid token", async () => {
    await expect(connect({})).rejects.toThrow();
    await expect(connect({ token: "x.y.z" })).rejects.toThrow();
    const customer = await newCustomer();
    await expect(connect({ token: customer.token, audience: "admin" })).rejects.toThrow();
  });

  it("reach the right people only", async () => {
    const [customer, stranger] = [await newCustomer(), await newCustomer()];
    const [mine, theirs, staff] = [
      await connect({ token: customer.token }),
      await connect({ token: stranger.token }),
      await connect({ token: admin.token, audience: "admin" }),
    ];
    const { number } = (await customer.post("/orders", orderOf([line("walnuts", "250g")]))).body.data;
    expect(await mine.until("notification:new")).toMatchObject({ type: "order_confirmed", readAt: null });
    expect((await staff.until("notification:new", (n) => n.type === "new_order")).title).toContain(number);
    await staff.until("inventory:changed");
    await move(admin, await orderId(number), "packed");
    expect(await mine.until("order:updated", ({ status }) => status === "packed")).toMatchObject({ number });

    const second = await connect({ token: customer.token });
    const [first] = (await customer.get("/notifications")).body.data;
    await customer.patch(`/notifications/${first.id}/read`);
    expect(await second.until("notification:unread")).toEqual({ unread: 1 });
    expect((await stranger.patch(`/notifications/${first.id}/read`)).status).toBe(404);
    await customer.patch("/notifications/read-all");
    expect((await customer.get("/notifications/unread-count")).body.data.unread).toBe(0);
    expect(theirs.events.filter(([name]) => name !== "shop:changed")).toEqual([]);
  });

  it("tell visitors that the shop has changed, and nothing else", async () => {
    const visitor = await connect({ audience: "visitor" });
    const customer = await newCustomer();
    await customer.post("/orders", orderOf([line("walnuts", "250g")]));
    await visitor.until("shop:changed");
    expect(new Set(visitor.events.map(([name]) => name))).toEqual(new Set(["shop:changed"]));
  });

  it("bring announcements to all customers", async () => {
    const customer = await newCustomer();
    const { until } = await connect({ token: customer.token });
    const bad = await admin.post("/admin/notifications/broadcast", { title: "Sale", body: "Look here", link: "//evil.example" });
    expect(bad.status).toBe(400);
    const sent = await admin.post("/admin/notifications/broadcast", { title: "New harvest", body: "Fresh walnuts are here", link: "/shop" });
    expect(sent.body.data.sentTo).toBeGreaterThan(0);
    expect(await until("notification:new")).toMatchObject({ type: "announcement", title: "New harvest" });
  });

  it("stop when the person signs out everywhere", async () => {
    const customer = await newCustomer();
    const { socket } = await connect({ token: customer.token });
    const gone = new Promise((resolve) => socket.on("disconnect", resolve));
    await admin.patch(`/admin/customers/${customer.id}/status`, { status: "blocked" });
    await gone;
  });
});

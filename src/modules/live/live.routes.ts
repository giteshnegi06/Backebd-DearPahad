import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/pool.js";
import { route } from "../../lib/route.js";
import { shopVersion } from "../catalog/catalog.service.js";

/**
 * Open pages ask here every few seconds whether something has changed, and only then load it again.
 * That also works on Vercel, where no server stays connected to the browsers.
 */
export const liveRoutes = Router();
export const adminLiveRoutes = Router();

const mark = z.string().describe("Another text than last time: something has changed");
const news = {
  unread: z.number(),
  newest: z
    .object({ id: z.string(), title: z.string(), body: z.string(), link: z.string().nullable(), createdAt: z.string() })
    .nullable()
    .describe("Latest notification"),
};
const newsOf = async (userId: string) => {
  const [count, newest] = await Promise.all([
    db.one<{ unread: number }>("SELECT count(*) AS unread FROM notifications WHERE user_id = $1 AND read_at IS NULL", [userId]),
    db.one("SELECT id, title, body, link, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1", [userId]),
  ]);
  return { unread: count!.unread, newest: newest ?? null };
};

route(liveRoutes, "", {
  method: "get",
  path: "/shop-version",
  tag: "2. Catalogue",
  summary: "Has the shop changed?",
  description: "Another version means that products, stock, categories or settings have changed: load them again.",
  access: "public",
  response: z.object({ version: mark }),
  handler: async ({ res }) => {
    // All visitors of the same moment share one answer.
    res.set("Cache-Control", "public, max-age=0, s-maxage=2");
    return { version: await shopVersion() };
  },
});
route(liveRoutes, "", {
  method: "get",
  path: "/updates",
  tag: "7. Notifications",
  summary: "Has anything of mine changed?",
  access: "customer",
  response: z.object({ orders: mark, ...news }),
  handler: async ({ user }) => {
    const [marks, latest] = await Promise.all([
      db.one<{ orders: string }>(
        `SELECT concat((SELECT max(updated_at) FROM orders WHERE user_id = $1), '/',
                (SELECT max(r.updated_at) FROM return_requests r JOIN orders o ON o.id = r.order_id WHERE o.user_id = $1)) AS orders`,
        [user.id],
      ),
      newsOf(user.id),
    ]);
    return { orders: marks!.orders, ...latest };
  },
});
route(adminLiveRoutes, "/admin", {
  method: "get",
  path: "/updates",
  tag: "Admin: notifications",
  summary: "Has anything changed?",
  access: "staff",
  response: z.object({ orders: mark, returns: mark, stock: mark, products: mark, customers: mark, ...news }),
  handler: async ({ user }) => {
    // The number of rows shows what was deleted.
    const markOf = (...tables: string[]) =>
      `concat_ws('/', ${tables.map((table) => `(SELECT concat(max(updated_at), '#', count(*)) FROM ${table})`).join(", ")})`;
    const [marks, latest] = await Promise.all([
      db.one<Record<"orders" | "returns" | "stock" | "products" | "customers", string>>(
        `SELECT ${markOf("orders")} AS orders, ${markOf("return_requests")} AS returns, ${markOf("inventory")} AS stock,
                ${markOf("products", "variants", "categories")} AS products, ${markOf("users")} AS customers`,
      ),
      newsOf(user.id),
    ]);
    return { ...marks!, ...latest };
  },
});

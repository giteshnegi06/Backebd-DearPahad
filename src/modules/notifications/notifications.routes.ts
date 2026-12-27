import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/pool.js";
import { notFound } from "../../lib/errors.js";
import { pageOf, route } from "../../lib/route.js";
import { idParams, pageQuery, uuid } from "../../lib/schemas.js";
import type { Access } from "../../middleware/auth.js";
import { rooms, send } from "../../realtime/socket.js";

const notification = z.object({
  id: uuid,
  type: z.string().meta({ example: "order_on_the_way" }),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable().describe("Page to open"),
  data: z.record(z.string(), z.unknown()),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});
const unreadCount = z.object({ unread: z.number() });

/** Shop and admin panel have the same endpoints; each person sees only their own notifications. */
function notificationRoutes(base: string, tag: string, access: Access) {
  const router = Router();
  const countUnread = async (userId: string) => ({
    unread: (await db.one<{ count: number }>(
      "SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL",
      [userId],
    ))!.count,
  });
  /** Other open tabs and devices show the new number too. */
  const announce = async (userId: string) => {
    const count = await countUnread(userId);
    send(rooms.user(userId), "notification:unread", count);
    return count;
  };

  route(router, base, {
    method: "get",
    path: "/notifications",
    tag,
    summary: "My notifications, newest first",
    access,
    query: pageQuery.extend({ unread: z.enum(["true", "false"]).optional() }),
    response: notification,
    paged: true,
    handler: async ({ req, query }) => {
      const where = `user_id = $1 ${query.unread === "true" ? "AND read_at IS NULL" : ""}`;
      const { id } = req.signedIn!;
      const [items, count] = await Promise.all([
        db.rows(
          `SELECT id, type, title, body, link, data, read_at, created_at FROM notifications WHERE ${where}
            ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
          [id, query.limit, (query.page - 1) * query.limit],
        ),
        db.one<{ count: number }>(`SELECT count(*) FROM notifications WHERE ${where}`, [id]),
      ]);
      return pageOf(items, count!.count, query);
    },
  });
  route(router, base, {
    method: "get",
    path: "/notifications/unread-count",
    tag,
    summary: "Number for the bell icon",
    access,
    response: unreadCount,
    handler: ({ req }) => countUnread(req.signedIn!.id),
  });
  route(router, base, {
    method: "patch",
    path: "/notifications/read-all",
    tag,
    summary: "Mark all as read",
    access,
    response: unreadCount,
    handler: async ({ req }) => {
      const { id } = req.signedIn!;
      await db.rows("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", [id]);
      return announce(id);
    },
  });
  route(router, base, {
    method: "patch",
    path: "/notifications/:id/read",
    tag,
    summary: "Mark one as read",
    access,
    params: idParams,
    response: unreadCount,
    handler: async ({ req, params }) => {
      const { id } = req.signedIn!;
      const found = await db.one(
        "UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id",
        [params.id, id],
      );
      if (!found) throw notFound("This notification");
      return announce(id);
    },
  });
  route(router, base, {
    method: "delete",
    path: "/notifications/:id",
    tag,
    summary: "Delete one",
    access,
    params: idParams,
    response: unreadCount,
    handler: async ({ req, params }) => {
      const { id } = req.signedIn!;
      await db.rows("DELETE FROM notifications WHERE id = $1 AND user_id = $2", [params.id, id]);
      return announce(id);
    },
  });
  return router;
}

export const customerNotificationRoutes = notificationRoutes("", "7. Notifications", "customer");
export const staffNotificationRoutes = notificationRoutes("/admin", "Admin: notifications", "staff");

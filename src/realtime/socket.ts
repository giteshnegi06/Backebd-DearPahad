import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { signedInUser } from "../middleware/auth.js";

/** Events the server sends. Clients send none: everything they do goes through the API. */
export type ServerEvents = {
  "notification:new": (notification: unknown) => void;
  "notification:unread": (payload: { unread: number }) => void;
  "order:updated": (payload: { number: string; status: string; paymentStatus: string }) => void;
  "shop:changed": () => void;
  "inventory:changed": (payload: { variantIds: string[] }) => void;
};

let io: Server<Record<string, never>, ServerEvents> | undefined;

export const rooms = {
  staff: "staff",
  /** Everyone who has the shop open, signed in or not. */
  shop: "shop",
  user: (id: string) => `user:${id}`,
  session: (id: string) => `session:${id}`,
};

export function startSocket(server: HttpServer) {
  io = new Server(server, {
    cors: { origin: [...env.STORE_ORIGINS, ...env.ADMIN_ORIGINS], credentials: true },
    maxHttpBufferSize: 10_000,
    serveClient: false,
  });

  io.use(async (socket, next) => {
    try {
      const { token, audience } = socket.handshake.auth as { token?: unknown; audience?: unknown };
      // Visitors without an account only hear that products or stock have changed.
      if (audience === "visitor") return next();
      const user = await signedInUser(String(token ?? ""), audience === "admin" ? "admin" : "store");
      socket.data = { user, audience };
      next();
    } catch (error) {
      const failure = new Error(error instanceof ApiError ? error.message : "Could not connect.");
      Object.assign(failure, { data: { code: error instanceof ApiError ? error.code : "SERVER_ERROR" } });
      next(failure);
    }
  });

  io.on("connection", (socket) => {
    const { user, audience } = socket.data;
    if (audience !== "admin") socket.join(rooms.shop);
    if (!user) return;
    socket.join([rooms.user(user.id), rooms.session(user.sessionId)]);
    if (audience === "admin") socket.join(rooms.staff);
    // The connection ends with its access token. The client then connects again with a new one.
    const timer = setTimeout(() => socket.disconnect(true), Math.min(user.expiresAt - Date.now(), 2 ** 31 - 1));
    socket.on("disconnect", () => clearTimeout(timer));
  });
  return io;
}

export function send<E extends keyof ServerEvents>(room: string, event: E, ...payload: Parameters<ServerEvents[E]>) {
  io?.to(room).emit(event, ...payload);
}
export const endSessionSockets = (sessionId: string) => io?.in(rooms.session(sessionId)).disconnectSockets(true);
export const stopSocket = () => io?.close();

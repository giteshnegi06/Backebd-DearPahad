import { waitUntil } from "@vercel/functions";
import { env, isTest } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { rooms, send } from "./socket.js";

let telling: Promise<void> | undefined;

/** The shop keeps finished pages. It builds them again after this. */
async function refreshPages() {
  // One change can be announced several times in a row.
  await new Promise((resolve) => setTimeout(resolve, 50));
  telling = undefined;
  try {
    const { ok, status } = await fetch(`${env.STORE_URL}/api/refresh`, { method: "POST", signal: AbortSignal.timeout(10_000) });
    if (!ok) throw new Error(`The shop answered ${status}`);
  } catch (error) {
    logger.warn({ err: error }, "The shop was not told of a change, its pages follow within a minute");
  }
}

/** After every change of products, stock or settings. */
export function announceShopChange() {
  send(rooms.shop, "shop:changed");
  if (!isTest) waitUntil((telling ??= refreshPages()));
}

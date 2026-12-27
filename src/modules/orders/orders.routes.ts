import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/pool.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { pageOf, route } from "../../lib/route.js";
import { email, optionalText, pageQuery, phone, uuid } from "../../lib/schemas.js";
import { orderLimit, trackLimit } from "../../middleware/rateLimits.js";
import { cartLines } from "../catalog/catalog.schemas.js";
import * as schemas from "./orders.schemas.js";
import * as orders from "./orders.service.js";

export const orderRoutes = Router();
const tag = "4. Orders";
const numberParams = z.object({ number: z.string().trim().toUpperCase().max(20).meta({ example: "DP7K3M9QXA" }) });

route(orderRoutes, "", {
  method: "post",
  path: "/orders",
  tag,
  summary: "Place an order",
  description: `Checks prices and stock again and reserves the packs, all in one step. Cash on delivery is confirmed at once. Online payments wait as pending_payment.

- Send an **Idempotency-Key** header (any random text, new for every checkout). Then a repeated request gives the same order instead of a second one.
- Send **expectedTotal**, the total the customer saw. If a price has changed since, the answer is PRICE_CHANGED.
- Error codes: OUT_OF_STOCK, NOT_FOR_SALE, PRICE_CHANGED, PIN_NOT_SERVICEABLE, PAYMENT_METHOD_UNAVAILABLE.`,
  access: "optional",
  before: [orderLimit],
  body: z
    .object({
      items: cartLines.min(1, "Your cart is empty"),
      addressId: uuid.optional().describe("A saved address, or send address"),
      address: schemas.addressInput.optional(),
      email: email.optional().describe("Needed only without an account"),
      paymentMethod: z.enum(["cod", "upi", "card", "netbanking"]),
      customerNote: optionalText(500),
      expectedTotal: z.number().optional().meta({ example: 997 }),
    })
    .refine(({ address, addressId }) => address || addressId, { message: "Please choose an address", path: ["address"] }),
  response: schemas.order,
  status: 201,
  handler: async ({ user, body, req }) => {
    let address: schemas.AddressInput | undefined = body.address;
    if (body.addressId) {
      if (!user) throw badRequest("ADDRESS_NEEDED", "Please enter an address.");
      address = await db.one<schemas.AddressInput>(
        "SELECT name, phone, line1, line2, landmark, city, state, pincode FROM addresses WHERE id = $1 AND user_id = $2",
        [body.addressId, user.id],
      );
      if (!address) throw notFound("This address");
    }
    const contact = user ? (user.email ?? "") : body.email;
    if (contact === undefined) throw badRequest("EMAIL_NEEDED", "Please sign in or enter your email address.");
    const key = req.get("Idempotency-Key")?.trim().slice(0, 100);
    return orders.placeOrder({
      user,
      email: contact,
      lines: body.items,
      address: address!,
      paymentMethod: body.paymentMethod,
      customerNote: body.customerNote,
      expectedTotal: body.expectedTotal,
      idempotencyKey: key || null,
    });
  },
});
route(orderRoutes, "", {
  method: "post",
  path: "/orders/track",
  tag,
  summary: "Track an order without signing in",
  description: "For the Track Order page: order number and the mobile number of the delivery address.",
  access: "public",
  before: [trackLimit],
  body: z.object({ orderNumber: z.string().trim().min(1).max(20), phone }),
  response: schemas.tracking,
  handler: ({ body }) => orders.track(body.orderNumber, body.phone),
});
route(orderRoutes, "", {
  method: "get",
  path: "/orders",
  tag,
  summary: "My orders",
  access: "customer",
  query: pageQuery,
  response: schemas.order,
  paged: true,
  handler: async ({ user, query }) => {
    const { orders: items, total } = await orders.ordersOfUser(user.id, query.page, query.limit);
    return pageOf(items, total, query);
  },
});
route(orderRoutes, "", {
  method: "get",
  path: "/orders/:number",
  tag,
  summary: "One of my orders",
  access: "customer",
  params: numberParams,
  response: schemas.order,
  handler: ({ user, params }) => orders.orderOfUser(user.id, params.number),
});
route(orderRoutes, "", {
  method: "post",
  path: "/orders/:number/cancel",
  tag,
  summary: "Cancel an order",
  description: "Possible until the parcel leaves the shop (canCancel).",
  access: "customer",
  params: numberParams,
  body: z.object({ reason: optionalText(300) }),
  response: schemas.order,
  handler: ({ user, params, body }) => orders.cancelByCustomer(user, params.number, body.reason),
});
route(orderRoutes, "", {
  method: "put",
  path: "/orders/:number/address",
  tag,
  summary: "Correct the delivery address",
  description: "Possible until the parcel leaves the shop (canChangeAddress).",
  access: "customer",
  params: numberParams,
  body: schemas.addressInput,
  response: schemas.order,
  handler: async ({ user, params, body }) => {
    await orders.changeAddress("number", params.number, body, user, user.id);
    return orders.orderOfUser(user.id, params.number);
  },
});

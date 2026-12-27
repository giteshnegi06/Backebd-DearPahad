import { Router } from "express";
import { z } from "zod";
import { type Db, db, transaction } from "../../db/pool.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { route } from "../../lib/route.js";
import { done, idParams, message, text, uuid } from "../../lib/schemas.js";
import { forgetSession } from "../../middleware/auth.js";
import { authLimit, codeLimit } from "../../middleware/rateLimits.js";
import { codeSent, contact, otp, profile } from "../auth/auth.routes.js";
import { profileColumns, startContactChange, verifyContactChange } from "../auth/auth.service.js";
import { cartLine, cartLines, lineKey, product } from "../catalog/catalog.schemas.js";
import { getCatalog, maxQuantity } from "../catalog/catalog.service.js";
import { addressInput, cart as cartSchema } from "../orders/orders.schemas.js";
import { type CartLine, quote } from "../orders/quote.js";

export const accountRoutes = Router();

// ── Cart ──
const cartTag = "3. Cart & wishlist";
const readCart = async (userId: string) =>
  quote(
    await db.rows<CartLine>(
      `SELECT p.slug, v.label AS size, c.quantity FROM cart_items c
         JOIN variants v ON v.id = c.variant_id JOIN products p ON p.id = v.product_id
        WHERE c.user_id = $1 ORDER BY c.created_at`,
      [userId],
    ),
  );

async function variantOf({ slug, size }: { slug: string; size: string }) {
  const found = (await getCatalog()).products
    .find((item) => item.slug === slug)
    ?.sizes.find(({ label }) => label === size);
  if (!found) throw notFound("This product");
  return found;
}
const productOf = async (slug: string) => {
  const found = (await getCatalog()).products.find((item) => item.slug === slug);
  if (!found) throw notFound("This product");
  return found;
};

route(accountRoutes, "", {
  method: "post",
  path: "/cart/quote",
  tag: cartTag,
  summary: "Price a cart without signing in",
  description:
    "Send the cart the website keeps in the browser. The answer has today's prices, stock, delivery charge and total.",
  access: "public",
  body: z.object({ items: cartLines }),
  response: cartSchema,
  handler: ({ body }) => quote(body.items),
});
route(accountRoutes, "", {
  method: "get",
  path: "/cart",
  tag: cartTag,
  summary: "My cart",
  access: "customer",
  response: cartSchema,
  handler: ({ user }) => readCart(user.id),
});
route(accountRoutes, "", {
  method: "put",
  path: "/cart/items",
  tag: cartTag,
  summary: "Set the quantity of one pack size",
  description: "Adds it if it is not in the cart yet.",
  access: "customer",
  body: cartLine,
  response: cartSchema,
  handler: async ({ user, body }) => {
    const { id } = await variantOf(body);
    await db.rows(
      `INSERT INTO cart_items (user_id, variant_id, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, variant_id) DO UPDATE SET quantity = excluded.quantity`,
      [user.id, id, body.quantity],
    );
    return readCart(user.id);
  },
});
route(accountRoutes, "", {
  method: "delete",
  path: "/cart/items",
  tag: cartTag,
  summary: "Remove one pack size",
  access: "customer",
  query: lineKey,
  response: cartSchema,
  handler: async ({ user, query }) => {
    // Also works for products that are no longer sold.
    await db.rows(
      `DELETE FROM cart_items c USING variants v, products p
        WHERE c.user_id = $1 AND v.id = c.variant_id AND p.id = v.product_id AND p.slug = $2 AND v.label = $3`,
      [user.id, query.slug, query.size],
    );
    return readCart(user.id);
  },
});
route(accountRoutes, "", {
  method: "delete",
  path: "/cart",
  tag: cartTag,
  summary: "Empty the cart",
  access: "customer",
  response: cartSchema,
  handler: async ({ user }) => {
    await db.rows("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    return quote([]);
  },
});
route(accountRoutes, "", {
  method: "post",
  path: "/cart/merge",
  tag: cartTag,
  summary: "Add the browser's cart after signing in",
  description:
    "Call it once after signing in, then empty the cart in the browser. If both carts hold the same pack, the larger quantity stays.",
  access: "customer",
  body: z.object({ items: cartLines }),
  response: cartSchema,
  handler: async ({ user, body }) => {
    const { products } = await getCatalog();
    const items = body.items.flatMap(({ slug, size, quantity }) => {
      const id = products.find((item) => item.slug === slug)?.sizes.find(({ label }) => label === size)?.id;
      return id ? { id, quantity: Math.min(quantity, maxQuantity) } : [];
    });
    if (items.length)
      await db.rows(
        `INSERT INTO cart_items (user_id, variant_id, quantity)
         SELECT $1, * FROM unnest($2::uuid[], $3::int[])
         ON CONFLICT (user_id, variant_id) DO UPDATE SET quantity = greatest(cart_items.quantity, excluded.quantity)`,
        [user.id, items.map(({ id }) => id), items.map(({ quantity }) => quantity)],
      );
    return readCart(user.id);
  },
});

// ── Wishlist and stock alerts ──
const slugParams = z.object({ slug: z.string().max(120).meta({ example: "walnuts" }) });
async function readWishlist(userId: string) {
  const [saved, { products }] = await Promise.all([
    db.rows<{ productId: string }>("SELECT product_id FROM wishlist_items WHERE user_id = $1 ORDER BY created_at DESC", [userId]),
    getCatalog(),
  ]);
  return saved.flatMap(({ productId }) => products.find(({ id }) => id === productId) ?? []);
}
route(accountRoutes, "", {
  method: "get",
  path: "/wishlist",
  tag: cartTag,
  summary: "My wishlist",
  access: "customer",
  response: z.array(product),
  handler: ({ user }) => readWishlist(user.id),
});
route(accountRoutes, "", {
  method: "put",
  path: "/wishlist/:slug",
  tag: cartTag,
  summary: "Add a product to the wishlist",
  access: "customer",
  params: slugParams,
  response: z.array(product),
  handler: async ({ user, params }) => {
    const { id } = await productOf(params.slug);
    await db.rows("INSERT INTO wishlist_items (user_id, product_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [user.id, id]);
    return readWishlist(user.id);
  },
});
route(accountRoutes, "", {
  method: "delete",
  path: "/wishlist/:slug",
  tag: cartTag,
  summary: "Remove a product from the wishlist",
  access: "customer",
  params: slugParams,
  response: z.array(product),
  handler: async ({ user, params }) => {
    await db.rows(
      "DELETE FROM wishlist_items w USING products p WHERE w.user_id = $1 AND p.id = w.product_id AND p.slug = $2",
      [user.id, params.slug],
    );
    return readWishlist(user.id);
  },
});
route(accountRoutes, "", {
  method: "put",
  path: "/stock-alerts",
  tag: cartTag,
  summary: "Tell me when it is back in stock",
  description: "For sold out pack sizes. Sends one notification and one email when it can be bought again.",
  access: "customer",
  body: lineKey,
  response: message,
  handler: async ({ user, body }) => {
    const { id, availability } = await variantOf(body);
    if (availability.shipsNow > 0) throw conflict("IN_STOCK", "This product is in stock.");
    await db.rows("INSERT INTO stock_alerts (user_id, variant_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [user.id, id]);
    return done("We will tell you when it is back.");
  },
});

// ── Profile and addresses ──
const tag = "5. Account";
route(accountRoutes, "", {
  method: "patch",
  path: "/account",
  tag,
  summary: "Change my name",
  description: "Email and mobile number are changed with POST /account/contact, because they need a code.",
  access: "customer",
  body: z.object({ name: text(80, 2) }),
  response: profile,
  handler: async ({ user, body }) => {
    const saved = await db.one(`UPDATE users SET name = $2 WHERE id = $1 RETURNING ${profileColumns}`, [user.id, body.name]);
    forgetSession(user.sessionId);
    return saved;
  },
});
route(accountRoutes, "", {
  method: "post",
  path: "/account/contact",
  tag,
  summary: "Add or change email or mobile number, step 1: send a code",
  description: "Send either email or phone. Nothing changes until the code is confirmed. In development the code is 1234.",
  access: "customer",
  before: [authLimit, codeLimit],
  body: contact,
  response: codeSent,
  status: 201,
  handler: ({ user, body }) => startContactChange(user.id, body),
});
route(accountRoutes, "", {
  method: "post",
  path: "/account/contact/verify",
  tag,
  summary: "Add or change email or mobile number, step 2: confirm the code",
  description: "CONTACT_IN_USE: another account uses it.",
  access: "customer",
  before: [authLimit],
  body: z.object({ verificationId: uuid, otp }),
  response: profile,
  handler: async ({ user, body }) => {
    const saved = await verifyContactChange(user.id, body.verificationId, body.otp);
    if (!saved) throw forbidden("Staff change their email in the admin panel.");
    forgetSession(user.sessionId);
    return saved;
  },
});

const savedInput = addressInput.extend({
  label: text(30).default("Home"),
  isDefault: z.boolean().default(false),
});
const savedAddress = z.object({
  id: z.uuid(),
  label: z.string(),
  name: z.string(),
  phone: z.string(),
  line1: z.string(),
  line2: z.string().nullable(),
  landmark: z.string().nullable(),
  city: z.string(),
  state: z.string(),
  pincode: z.string(),
  isDefault: z.boolean(),
});
const addressColumns = "id, label, name, phone, line1, line2, landmark, city, state, pincode, is_default";
const readAddresses = (userId: string) =>
  db.rows(`SELECT ${addressColumns} FROM addresses WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`, [userId]);
const values = (a: z.output<typeof savedInput>) => [
  a.label, a.name, a.phone, a.line1, a.line2, a.landmark, a.city, a.state, a.pincode,
];
const maxAddresses = 10;

/** Locks the person, so two requests cannot both make a default address or pass the limit. */
const lockUser = (tx: Db, userId: string) => tx.one("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);

route(accountRoutes, "", {
  method: "get",
  path: "/account/addresses",
  tag,
  summary: "My addresses",
  access: "customer",
  response: z.array(savedAddress),
  handler: ({ user }) => readAddresses(user.id),
});
route(accountRoutes, "", {
  method: "post",
  path: "/account/addresses",
  tag,
  summary: "Save an address",
  description: "The first one becomes the default. Up to 10.",
  access: "customer",
  body: savedInput,
  response: z.array(savedAddress),
  status: 201,
  handler: async ({ user, body }) => {
    await transaction(async (tx) => {
      await lockUser(tx, user.id);
      const { count } = (await tx.one<{ count: number }>("SELECT count(*) FROM addresses WHERE user_id = $1", [user.id]))!;
      if (count >= maxAddresses) throw badRequest("TOO_MANY_ADDRESSES", `You can save up to ${maxAddresses} addresses.`);
      const isDefault = body.isDefault || count === 0;
      if (isDefault) await tx.rows("UPDATE addresses SET is_default = false WHERE user_id = $1 AND is_default", [user.id]);
      await tx.rows(
        `INSERT INTO addresses (user_id, is_default, label, name, phone, line1, line2, landmark, city, state, pincode)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [user.id, isDefault, ...values(body)],
      );
    });
    return readAddresses(user.id);
  },
});
route(accountRoutes, "", {
  method: "put",
  path: "/account/addresses/:id",
  tag,
  summary: "Change an address",
  access: "customer",
  params: idParams,
  body: savedInput,
  response: z.array(savedAddress),
  handler: async ({ user, params, body }) => {
    await transaction(async (tx) => {
      await lockUser(tx, user.id);
      if (body.isDefault)
        await tx.rows("UPDATE addresses SET is_default = false WHERE user_id = $1 AND is_default AND id <> $2", [user.id, params.id]);
      const changed = await tx.one(
        `UPDATE addresses SET is_default = is_default OR $3, label=$4, name=$5, phone=$6, line1=$7, line2=$8, landmark=$9,
                city=$10, state=$11, pincode=$12 WHERE user_id = $1 AND id = $2 RETURNING id`,
        [user.id, params.id, body.isDefault, ...values(body)],
      );
      if (!changed) throw notFound("This address");
    });
    return readAddresses(user.id);
  },
});
route(accountRoutes, "", {
  method: "delete",
  path: "/account/addresses/:id",
  tag,
  summary: "Delete an address",
  access: "customer",
  params: idParams,
  response: z.array(savedAddress),
  handler: async ({ user, params }) => {
    await transaction(async (tx) => {
      await lockUser(tx, user.id);
      const gone = await tx.one<{ isDefault: boolean }>(
        "DELETE FROM addresses WHERE user_id = $1 AND id = $2 RETURNING is_default",
        [user.id, params.id],
      );
      if (!gone) throw notFound("This address");
      if (gone.isDefault)
        await tx.rows(
          "UPDATE addresses SET is_default = true WHERE id = (SELECT id FROM addresses WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1)",
          [user.id],
        );
    });
    return readAddresses(user.id);
  },
});

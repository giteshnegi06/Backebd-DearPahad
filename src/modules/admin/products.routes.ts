import { Router } from "express";
import { z } from "zod";
import { type Db, db, transaction } from "../../db/pool.js";
import { audit } from "../../lib/audit.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { change } from "../../lib/events.js";
import { imageUrl, likeText, storedImage, toPaise, toRupees } from "../../lib/format.js";
import { pageOf, route } from "../../lib/route.js";
import { date, done, idParams, message, optionalText, pageQuery, rupees, text, uuid } from "../../lib/schemas.js";
import { uploadLimit } from "../../middleware/rateLimits.js";
import { forgetCatalog } from "../catalog/catalog.service.js";
import { changeStock } from "../inventory/inventory.service.js";
import { receiveImages, saveImage } from "../uploads/images.js";

export const adminProductRoutes = Router();
const base = "/admin";
const tag = "Admin: products";

const slug = z
  .string()
  .trim()
  .max(120)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use only small letters, numbers and single hyphens")
  .meta({ example: "wild-forest-honey" });
/** A picture of the shop's own folder, or one uploaded here. Nothing from other websites. */
const image = z
  .string()
  .trim()
  .max(300)
  .transform((src) => storedImage(src)!)
  .refine((src) => /^\/(images|uploads)\/[\w./-]+$/.test(src) && !src.includes(".."), "Please upload the picture first");

// ── Pictures ──
route(adminProductRoutes, base, {
  method: "post",
  path: "/uploads",
  tag,
  summary: "Upload product pictures",
  description: "Up to 8 pictures of 8 MB each, as form field “images”. Send the returned addresses with the product.",
  access: "staff",
  before: [uploadLimit, receiveImages("images", 8)],
  files: "images",
  response: z.array(z.object({ src: z.string() })),
  status: 201,
  handler: async ({ req }) => {
    const files = (req.files ?? []) as Express.Multer.File[];
    if (!files.length) throw badRequest("NO_IMAGE", "Please choose a picture.");
    const names = await Promise.all(files.map(({ buffer }) => saveImage(buffer, "public", 1600)));
    return names.map((name) => ({ src: imageUrl(`/uploads/${name}`)! }));
  },
});

// ── Categories ──
const categoryInput = z.object({
  name: text(80, 2),
  slug,
  description: z.string().trim().max(500).default(""),
  image: image.nullish(),
  position: z.number().int().min(0).max(10_000).default(0),
  isActive: z.boolean().default(true),
  seoTitle: optionalText(120),
  seoDescription: optionalText(320),
});
const categoryValues = (c: z.output<typeof categoryInput>) => [
  c.name, c.slug, c.description, c.image ?? null, c.position, c.isActive, c.seoTitle, c.seoDescription,
];
const readCategories = async () =>
  (
    await db.rows(
      `SELECT c.id, c.name, c.slug, c.description, c.image, c.position, c.is_active, c.seo_title, c.seo_description,
              (SELECT count(*) FROM products p WHERE p.category_id = c.id AND p.status <> 'archived') AS product_count
         FROM categories c ORDER BY c.position, c.name`,
    )
  ).map((row) => ({ ...row, image: imageUrl(row.image) }));

route(adminProductRoutes, base, {
  method: "get",
  path: "/categories",
  tag,
  summary: "All categories",
  access: "staff",
  handler: readCategories,
});
route(adminProductRoutes, base, {
  method: "post",
  path: "/categories",
  tag,
  summary: "Add a category",
  access: "staff",
  body: categoryInput,
  status: 201,
  handler: async ({ body, req }) => {
    await transaction(async (tx) => {
      const row = await tx.one<{ id: string }>(
        `INSERT INTO categories (name, slug, description, image, position, is_active, seo_title, seo_description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        categoryValues(body),
      );
      await audit(tx, req, "create", "category", row!.id, { name: body.name });
    });
    forgetCatalog();
    return readCategories();
  },
});
route(adminProductRoutes, base, {
  method: "put",
  path: "/categories/:id",
  tag,
  summary: "Change a category",
  access: "staff",
  params: idParams,
  body: categoryInput,
  handler: async ({ params, body, req }) => {
    await transaction(async (tx) => {
      const row = await tx.one(
        `UPDATE categories SET name=$2, slug=$3, description=$4, image=$5, position=$6, is_active=$7, seo_title=$8,
                seo_description=$9 WHERE id=$1 RETURNING id`,
        [params.id, ...categoryValues(body)],
      );
      if (!row) throw notFound("This category");
      await audit(tx, req, "update", "category", params.id, { name: body.name });
    });
    forgetCatalog();
    return readCategories();
  },
});
route(adminProductRoutes, base, {
  method: "delete",
  path: "/categories/:id",
  tag,
  summary: "Delete a category",
  description: "A category with products needs “moveTo”: they all go to that category first, archived ones too.",
  access: "staff",
  params: idParams,
  query: z.object({ moveTo: uuid.optional() }),
  handler: async ({ params, query, req }) => {
    await transaction(async (tx) => {
      if (query.moveTo) {
        if (query.moveTo === params.id) throw badRequest("SAME_CATEGORY", "Please choose another category for the products.");
        // Locked, so nobody deletes it while the products move in.
        if (!(await tx.one("SELECT 1 FROM categories WHERE id = $1 FOR SHARE", [query.moveTo]))) throw notFound("The other category");
        await tx.rows("UPDATE products SET category_id = $2 WHERE category_id = $1", [params.id, query.moveTo]);
      }
      const used = await tx.one("SELECT 1 FROM products WHERE category_id = $1 LIMIT 1", [params.id]);
      if (used) throw conflict("IN_USE", "This category still has products. Move them first, or hide the category.");
      const row = await tx.one<{ name: string }>("DELETE FROM categories WHERE id = $1 RETURNING name", [params.id]);
      if (!row) throw notFound("This category");
      await audit(tx, req, "delete", "category", params.id, { name: row.name, ...(query.moveTo && { productsMovedTo: query.moveTo }) });
    });
    forgetCatalog();
    return readCategories();
  },
});

// ── Products ──
export const salePolicy = z.enum(["deny", "backorder", "preorder"]);
export const stockSettings = z.object({
  lowStockThreshold: z.number().int().min(0).max(100_000).default(10),
  salePolicy: salePolicy.default("deny").describe("What happens without stock: sold out, backorder or pre-order"),
  oversellLimit: z.number().int().min(1).max(100_000).nullable().default(null).describe("Most packs that can wait; null: no limit"),
  expectedDate: date.nullable().default(null).describe("When new stock arrives. Required for pre-orders"),
});
export const needsDate = <T extends { salePolicy: string; expectedDate: string | null }>(value: T) =>
  value.salePolicy !== "preorder" || value.expectedDate !== null;
export const needsDateError = { message: "A pre-order needs the date it ships from", path: ["expectedDate"] };

const sizeInput = stockSettings
  .extend({
    id: uuid.optional().describe("Leave out for a new pack size"),
    label: text(40).meta({ example: "250g" }),
    sku: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9][A-Z0-9._-]{1,39}$/, "Use 2 to 40 letters, numbers, dots or hyphens")
      .meta({ example: "DP-WAL-250G" }),
    price: rupees.min(1),
    originalPrice: rupees.nullish().describe("Price before the discount"),
    openingStock: z.number().int().min(0).max(1_000_000).default(0).describe("Only used for a new pack size"),
  })
  .refine(needsDate, needsDateError)
  .refine(({ price, originalPrice }) => !originalPrice || originalPrice > price, {
    message: "The original price must be higher than the price",
    path: ["originalPrice"],
  });
const productInput = z.object({
  name: text(120, 2),
  localName: optionalText(120),
  slug,
  categoryId: uuid,
  status: z.enum(["draft", "active", "paused"]).default("draft"),
  image: image.nullish().describe("The pack on a transparent background"),
  photos: z.array(z.object({ src: image, alt: z.string().trim().max(200).default("") })).max(10).default([]),
  badges: z.array(text(40)).max(5).default([]),
  intro: z.string().trim().max(600).default(""),
  description: z.string().trim().max(5000).default(""),
  usageTitle: z.string().trim().max(120).default(""),
  usageText: z.string().trim().max(2000).default(""),
  notFood: z.boolean().default(false),
  position: z.number().int().min(0).max(10_000).default(0),
  searchKeywords: z.string().trim().max(500).default("").describe("Other words people search for, such as Hindi names"),
  seoTitle: optionalText(120),
  seoDescription: optionalText(320),
  sizes: z
    .array(sizeInput)
    .min(1, "Add at least one pack size")
    .max(20)
    .refine((sizes) => new Set(sizes.map(({ label }) => label.toLowerCase())).size === sizes.length, "Two pack sizes have the same name")
    .refine((sizes) => new Set(sizes.map(({ sku }) => sku)).size === sizes.length, "Two pack sizes have the same SKU"),
});
type ProductInput = z.output<typeof productInput>;

const productValues = (p: ProductInput) => [
  p.categoryId, p.slug, p.name, p.localName, p.image ?? null, p.badges, p.intro, p.description, p.usageTitle, p.usageText,
  p.notFood, p.status, p.position, p.searchKeywords, p.seoTitle, p.seoDescription,
];

async function readProduct(id: string) {
  const row = await db.one(
    `SELECT p.*, c.name AS category,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('src', f.src, 'alt', f.alt) ORDER BY f.position), '[]')
               FROM product_photos f WHERE f.product_id = p.id) AS photos,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'label', v.label, 'sku', v.sku, 'pricePaise', v.price_paise,
                      'originalPricePaise', v.original_price_paise, 'onHand', i.on_hand, 'reserved', i.reserved,
                      'waiting', i.waiting, 'lowStockThreshold', i.low_stock_threshold, 'salePolicy', i.sale_policy,
                      'oversellLimit', i.oversell_limit, 'expectedDate', i.expected_date) ORDER BY v.position, v.price_paise), '[]')
               FROM variants v JOIN inventory i ON i.variant_id = v.id WHERE v.product_id = p.id AND v.is_active) AS sizes
       FROM products p JOIN categories c ON c.id = p.category_id WHERE p.id = $1`,
    [id],
  );
  if (!row) throw notFound("This product");
  return {
    ...row,
    image: imageUrl(row.image),
    photos: row.photos.map((photo: { src: string; alt: string }) => ({ ...photo, src: imageUrl(photo.src) })),
    sizes: row.sizes.map(({ pricePaise, originalPricePaise, ...size }: Record<string, number>) => ({
      ...size,
      price: toRupees(pricePaise!),
      originalPrice: originalPricePaise == null ? null : toRupees(originalPricePaise),
    })),
  };
}

/** Saves photos and pack sizes. Returns new pack sizes with their opening stock. */
async function saveParts(tx: Db, productId: string, input: ProductInput) {
  await tx.rows("DELETE FROM product_photos WHERE product_id = $1", [productId]);
  if (input.photos.length)
    await tx.rows(
      `INSERT INTO product_photos (product_id, src, alt, position)
       SELECT $1, src, alt, position FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS f(src, alt, position)`,
      [productId, input.photos.map(({ src }) => src), input.photos.map(({ alt }) => alt)],
    );

  const old = await tx.rows<{ id: string; sku: string }>("SELECT id, sku FROM variants WHERE product_id = $1", [productId]);
  // Removed sizes stay in the database, because orders and the stock history point to them.
  await tx.rows("UPDATE variants SET is_active = false WHERE product_id = $1", [productId]);
  const opening: { variantId: string; quantity: number }[] = [];
  for (const [position, size] of input.sizes.entries()) {
    // A size that was removed earlier and is added again gets its stock and history back.
    const known = size.id
      ? old.find(({ id }) => id === size.id)
      : old.find(({ sku }) => sku.toUpperCase() === size.sku);
    if (size.id && !known) throw badRequest("UNKNOWN_VARIANT", "One of the pack sizes belongs to another product.");
    const values = [
      size.label, size.sku, toPaise(size.price), size.originalPrice ? toPaise(size.originalPrice) : null, position,
    ];
    let id = known?.id;
    if (id)
      await tx.rows(
        `UPDATE variants SET label=$2, sku=$3, price_paise=$4, original_price_paise=$5, position=$6, is_active=true WHERE id=$1`,
        [id, ...values],
      );
    else {
      id = (await tx.one<{ id: string }>(
        `INSERT INTO variants (product_id, label, sku, price_paise, original_price_paise, position)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [productId, ...values],
      ))!.id;
      if (size.openingStock) opening.push({ variantId: id, quantity: size.openingStock });
    }
    await tx.rows(
      `INSERT INTO inventory (variant_id, low_stock_threshold, sale_policy, oversell_limit, expected_date) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (variant_id) DO UPDATE SET low_stock_threshold = excluded.low_stock_threshold,
          sale_policy = excluded.sale_policy, oversell_limit = excluded.oversell_limit, expected_date = excluded.expected_date`,
      [id, size.lowStockThreshold, size.salePolicy, size.oversellLimit, size.expectedDate],
    );
  }
  return opening;
}

/** Turns the database's complaint about a duplicate into a sentence staff understands. */
async function explainDuplicates<T>(work: Promise<T>) {
  try {
    return await work;
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code === "23505" && constraint === "products_slug_key")
      throw conflict("SLUG_TAKEN", "Another product already has this web address.");
    if (code === "23505" && constraint === "variants_sku_key")
      throw conflict("SKU_TAKEN", "Another pack size already has this SKU.");
    throw error;
  }
}

route(adminProductRoutes, base, {
  method: "get",
  path: "/products",
  tag,
  summary: "List and search products",
  access: "staff",
  query: pageQuery.extend({
    q: z.string().trim().max(100).optional(),
    status: z.enum(["draft", "active", "paused", "archived"]).optional(),
    categoryId: uuid.optional(),
  }),
  paged: true,
  handler: async ({ query }) => {
    const where = `($1::text IS NULL OR p.name ILIKE $1 OR p.local_name ILIKE $1 OR p.slug ILIKE $1 OR p.search_keywords ILIKE $1 OR word_similarity($1, p.name) >= 0.5
        OR EXISTS (SELECT 1 FROM variants v WHERE v.product_id = p.id AND v.sku::text ILIKE $1))
      AND (p.status = $2 OR ($2::text IS NULL AND p.status <> 'archived')) AND ($3::uuid IS NULL OR p.category_id = $3)`;
    const params = [query.q ? likeText(query.q) : null, query.status ?? null, query.categoryId ?? null];
    const [items, count] = await Promise.all([
      db.rows(
        `SELECT p.id, p.name, p.local_name, p.slug, p.image, p.status, p.position, c.name AS category, p.updated_at,
                count(v.id) AS sizes, min(v.price_paise) AS from_paise,
                coalesce(sum(i.on_hand - i.reserved), 0) AS available, coalesce(sum(i.waiting), 0) AS waiting
           FROM products p JOIN categories c ON c.id = p.category_id
           LEFT JOIN variants v ON v.product_id = p.id AND v.is_active LEFT JOIN inventory i ON i.variant_id = v.id
          WHERE ${where} GROUP BY p.id, c.name ORDER BY p.position, p.name LIMIT $4 OFFSET $5`,
        [...params, query.limit, (query.page - 1) * query.limit],
      ),
      db.one<{ count: number }>(`SELECT count(*) FROM products p WHERE ${where}`, params),
    ]);
    return pageOf(
      items.map(({ fromPaise, ...item }) => ({
        ...item,
        image: imageUrl(item.image),
        priceFrom: fromPaise === null ? null : toRupees(fromPaise),
      })),
      count!.count,
      query,
    );
  },
});
route(adminProductRoutes, base, {
  method: "get",
  path: "/products/:id",
  tag,
  summary: "One product with all details",
  access: "staff",
  params: idParams,
  handler: ({ params }) => readProduct(params.id),
});
route(adminProductRoutes, base, {
  method: "post",
  path: "/products",
  tag,
  summary: "Add a product",
  access: "staff",
  body: productInput,
  status: 201,
  handler: async ({ body, req, user }) => {
    const id = await explainDuplicates(
      change(async (tx, events) => {
        const row = await tx.one<{ id: string }>(
          `INSERT INTO products (category_id, slug, name, local_name, image, badges, intro, description, usage_title, usage_text,
              not_food, status, position, search_keywords, seo_title, seo_description)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
          productValues(body),
        );
        await tx.rows("DELETE FROM product_old_slugs WHERE slug = $1", [body.slug]);
        const opening = await saveParts(tx, row!.id, body);
        if (opening.length)
          await changeStock(tx, events, opening.map((item) => ({ ...item, type: "received", note: "Opening stock" })), user.id);
        await audit(tx, req, "create", "product", row!.id, { name: body.name });
        events.after(forgetCatalog);
        return row!.id;
      }),
    );
    return readProduct(id);
  },
});
route(adminProductRoutes, base, {
  method: "put",
  path: "/products/:id",
  tag,
  summary: "Change a product",
  description:
    "Send the whole product. Pack sizes that are missing are taken off sale. A new web address (slug) keeps the old one working. Stock is changed under Inventory.",
  access: "staff",
  params: idParams,
  body: productInput,
  handler: async ({ params, body, req, user }) => {
    await explainDuplicates(
      change(async (tx, events) => {
        const old = await tx.one<{ slug: string }>("SELECT slug FROM products WHERE id = $1 FOR UPDATE", [params.id]);
        if (!old) throw notFound("This product");
        await tx.rows(
          `UPDATE products SET category_id=$2, slug=$3, name=$4, local_name=$5, image=$6, badges=$7, intro=$8, description=$9,
              usage_title=$10, usage_text=$11, not_food=$12, status=$13, position=$14, search_keywords=$15, seo_title=$16,
              seo_description=$17 WHERE id=$1`,
          [params.id, ...productValues(body)],
        );
        if (old.slug !== body.slug)
          await Promise.all([
            tx.rows("DELETE FROM product_old_slugs WHERE slug = $1", [body.slug]),
            tx.rows(
              "INSERT INTO product_old_slugs (slug, product_id) VALUES ($1, $2) ON CONFLICT (slug) DO UPDATE SET product_id = excluded.product_id",
              [old.slug, params.id],
            ),
          ]);
        const opening = await saveParts(tx, params.id, body);
        if (opening.length)
          await changeStock(tx, events, opening.map((item) => ({ ...item, type: "received", note: "Opening stock" })), user.id);
        await audit(tx, req, "update", "product", params.id, { name: body.name });
        events.after(forgetCatalog);
      }),
    );
    return readProduct(params.id);
  },
});
route(adminProductRoutes, base, {
  method: "patch",
  path: "/products/:id/status",
  tag,
  summary: "Put on sale, pause or archive a product",
  access: "staff",
  params: idParams,
  body: z.object({ status: z.enum(["draft", "active", "paused", "archived"]) }),
  response: message,
  handler: async ({ params, body, req }) => {
    await transaction(async (tx) => {
      const row = await tx.one<{ name: string }>("UPDATE products SET status = $2 WHERE id = $1 RETURNING name", [params.id, body.status]);
      if (!row) throw notFound("This product");
      await audit(tx, req, body.status, "product", params.id, { name: row.name });
    });
    forgetCatalog();
    return done("The product was changed.");
  },
});
route(adminProductRoutes, base, {
  method: "delete",
  path: "/products/:id",
  tag,
  summary: "Delete an archived product for good",
  description: "Its sizes, photos and stock history go too. A product that was ever ordered stays, because the orders point to it.",
  access: "staff",
  params: idParams,
  response: message,
  handler: async ({ params, req }) => {
    await transaction(async (tx) => {
      const row = await tx.one<{ name: string; status: string }>("SELECT name, status FROM products WHERE id = $1 FOR UPDATE", [params.id]);
      if (!row) throw notFound("This product");
      if (row.status !== "archived") throw conflict("NOT_ARCHIVED", "Please move the product to the archive first.");
      const ordered = await tx.one(
        "SELECT 1 FROM order_items o JOIN variants v ON v.id = o.variant_id WHERE v.product_id = $1 LIMIT 1",
        [params.id],
      );
      if (ordered) throw conflict("IN_ORDERS", "This product was ordered before, so it stays in the archive. Customers do not see it there.");
      await tx.rows("DELETE FROM products WHERE id = $1", [params.id]);
      await audit(tx, req, "delete", "product", params.id, { name: row.name });
    });
    forgetCatalog();
    return done("The product was deleted.");
  },
});

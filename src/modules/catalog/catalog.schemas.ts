import { z } from "zod";
import { text, uuid } from "../../lib/schemas.js";

export const availability = z.object({
  status: z.enum(["in_stock", "low_stock", "backorder", "preorder", "out_of_stock"]),
  canBuy: z.boolean(),
  maxQuantity: z.number().describe("Most packs one order can hold right now, 10 at most"),
  shipsNow: z.number().describe("Packs that can ship at once, 10 at most"),
  expectedDate: z.string().nullable(),
  message: z.string().meta({ example: "Only 3 left" }),
});
export const product = z.object({
  id: uuid,
  slug: z.string().meta({ example: "walnuts" }),
  name: z.string().meta({ example: "Walnuts" }),
  localName: z.string().nullable(),
  category: z.string(),
  categorySlug: z.string(),
  sizes: z.array(
    z.object({
      id: uuid,
      label: z.string().meta({ example: "250g" }),
      sku: z.string(),
      price: z.number().meta({ example: 449 }),
      originalPrice: z.number().nullable().meta({ example: 599 }),
      discountPercent: z.number(),
      availability,
    }),
  ),
  image: z.string().nullable(),
  photos: z.array(z.object({ src: z.string(), alt: z.string() })),
  badges: z.array(z.string()),
  intro: z.string(),
  description: z.string(),
  usage: z.object({ title: z.string(), text: z.string() }),
  notFood: z.boolean(),
  searchKeywords: z.string().describe("Other names people type in the search field"),
  canBuy: z.boolean(),
  updatedAt: z.string(),
});
export const productDetail = product.extend({
  seo: z.object({
    title: z.string(),
    description: z.string(),
    canonical: z.string(),
    image: z.string().nullable(),
    jsonLd: z.array(z.record(z.string(), z.unknown())).describe("Put into <script type=application/ld+json>"),
  }),
  related: z.array(product),
});
export const category = z.object({
  id: uuid,
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  image: z.string().nullable(),
  productCount: z.number(),
  seo: z.object({ title: z.string(), description: z.string() }),
});

/** One line of a cart, named the way the shop saves it: product slug and size label. */
export const lineKey = z.object({
  slug: text(120).meta({ example: "walnuts" }),
  size: text(40).meta({ example: "250g" }),
});
export const cartLine = lineKey.extend({ quantity: z.number().int().min(1).max(10).meta({ example: 2 }) });
export const cartLines = z
  .array(cartLine)
  .max(50)
  .refine((lines) => new Set(lines.map(({ slug, size }) => `${slug} ${size}`)).size === lines.length, {
    message: "The same pack size appears twice",
  });

import { type RequestHandler, Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { ApiError, notFound } from "../../lib/errors.js";
import { pageOf, route } from "../../lib/route.js";
import { pageQuery, pincode } from "../../lib/schemas.js";
import { deliveryFor, getSettings } from "../settings/settings.service.js";
import { category, product, productDetail } from "./catalog.schemas.js";
import { getCatalog, searchProducts, seoOf, sortProducts } from "./catalog.service.js";

export const catalogRoutes = Router();
const tag = "2. Catalogue";

/** Browsers and CDNs may keep the answer for a moment and show it while they fetch a new one. */
const shared: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "public, max-age=15, stale-while-revalidate=60");
  next();
};

route(catalogRoutes, "", {
  method: "get",
  path: "/categories",
  tag,
  summary: "All categories",
  access: "public",
  before: [shared],
  response: z.array(category),
  handler: async () => (await getCatalog()).categories,
});
route(catalogRoutes, "", {
  method: "get",
  path: "/products",
  tag,
  summary: "List, filter and search products",
  description: "Search looks in name, local name, category, short text and keywords, and forgives small typing mistakes.",
  access: "public",
  before: [shared],
  query: pageQuery.extend({
    q: z.string().trim().max(100).optional().meta({ example: "walnut" }),
    category: z.string().max(120).optional().describe("Category slug").meta({ example: "dry-fruits" }),
    sort: z.enum(["featured", "price-low", "price-high", "newest", "name"]).default("featured"),
    inStock: z.enum(["true", "false"]).optional().describe("true: only products that can be ordered"),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
  response: product,
  paged: true,
  handler: async ({ query }) => {
    const catalog = await getCatalog();
    const found = searchProducts(catalog, query.q ?? "").filter(
      (item) =>
        (!query.category || item.categorySlug === query.category) && (query.inStock !== "true" || item.canBuy),
    );
    const sorted = sortProducts(found, query.sort, catalog.rows);
    const start = (query.page - 1) * query.limit;
    return pageOf(sorted.slice(start, start + query.limit), sorted.length, query);
  },
});
route(catalogRoutes, "", {
  method: "get",
  path: "/products/:slug",
  tag,
  summary: "One product with search engine data",
  description: "If the product was renamed, the answer is a 404 with code MOVED and details.slug, its new address.",
  access: "public",
  before: [shared],
  params: z.object({ slug: z.string().max(120).meta({ example: "walnuts" }) }),
  response: productDetail,
  handler: async ({ params }) => {
    const catalog = await getCatalog();
    const index = catalog.products.findIndex(({ slug }) => slug === params.slug);
    const found = catalog.products[index];
    if (!found) {
      const slug = catalog.oldSlugs.get(params.slug);
      if (slug) throw new ApiError(404, "MOVED", "This product has a new address.", { slug });
      throw notFound("This product");
    }
    const others = catalog.products.filter(({ id }) => id !== found.id);
    const related = [
      ...others.filter(({ categorySlug }) => categorySlug === found.categorySlug),
      ...others.filter(({ categorySlug }) => categorySlug !== found.categorySlug),
    ].slice(0, 5);
    return { ...found, seo: seoOf(catalog.rows[index]!, found), related };
  },
});
route(catalogRoutes, "", {
  method: "get",
  path: "/delivery/check",
  tag,
  summary: "Check delivery to a PIN code",
  access: "public",
  query: z.object({ pincode }),
  response: z.object({
    pincode: z.string(),
    isServiceable: z.boolean(),
    isRemote: z.boolean(),
    codAvailable: z.boolean(),
    dispatchDays: z.number(),
    deliveryDaysMin: z.number(),
    deliveryDaysMax: z.number(),
  }),
  handler: ({ query }) => deliveryFor(query.pincode),
});
route(catalogRoutes, "", {
  method: "get",
  path: "/config",
  tag,
  summary: "Shop settings the website shows",
  description: "Shipping fee, free shipping limit, delivery times, payment methods and customer care details.",
  access: "public",
  before: [shared],
  handler: async () => {
    const { codEnabled, onlinePaymentsEnabled, paymentHoldMinutes: _hold, ...settings } = await getSettings();
    return {
      ...settings,
      maxQuantity: 10,
      loginWith: [...(env.SMS_MODE === "off" ? [] : ["phone"]), "email"],
      paymentMethods: [...(onlinePaymentsEnabled ? ["upi", "card", "netbanking"] : []), ...(codEnabled ? ["cod"] : [])],
    };
  },
});

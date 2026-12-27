import { createHash } from "node:crypto";
import { env } from "../../config/env.js";
import { db } from "../../db/pool.js";
import { Cache, shopSeconds } from "../../lib/cache.js";
import { indianToday, imageUrl, toRupees } from "../../lib/format.js";
import { announceShopChange } from "../../realtime/shop.js";
import { sellable, type StockRow } from "../inventory/inventory.service.js";
import { getSettings } from "../settings/settings.service.js";

/** Most packs of one size in a cart, the same number as in the shop. */
export const maxQuantity = 10;

export type AvailabilityStatus = "in_stock" | "low_stock" | "backorder" | "preorder" | "out_of_stock";
export type Availability = {
  status: AvailabilityStatus;
  canBuy: boolean;
  maxQuantity: number;
  /** Packs that can ship at once. More of them have to wait. */
  shipsNow: number;
  expectedDate: string | null;
  message: string;
};

export function availabilityOf(stock: StockRow): Availability {
  const available = Math.max(stock.onHand - stock.reserved, 0);
  const limit = Math.min(sellable(stock) ?? maxQuantity, maxQuantity);
  const base = { canBuy: limit > 0, maxQuantity: limit, shipsNow: Math.min(available, maxQuantity) };
  if (available > 0) {
    const low = available <= stock.lowStockThreshold;
    return {
      ...base,
      status: low ? "low_stock" : "in_stock",
      expectedDate: null,
      message: low && available <= 5 ? `Only ${available} left` : low ? "Few left" : "In stock",
    };
  }
  if (!limit) return { ...base, status: "out_of_stock", expectedDate: null, message: "Sold out" };
  // A date that has passed helps nobody.
  const expectedDate = stock.expectedDate && stock.expectedDate >= indianToday() ? stock.expectedDate : null;
  const day =
    expectedDate &&
    new Date(expectedDate).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return stock.salePolicy === "preorder"
    ? { ...base, status: "preorder", expectedDate, message: day ? `Pre-order. Ships from ${day}` : "Pre-order. Ships soon" }
    : { ...base, status: "backorder", expectedDate, message: day ? `On backorder. Expected ${day}` : "On backorder. Ships when it arrives" };
}

type SizeRow = StockRow & { id: string; label: string; sku: string; pricePaise: number; originalPricePaise: number | null };
export type ProductRow = {
  id: string;
  slug: string;
  name: string;
  localName: string | null;
  category: string;
  categorySlug: string;
  image: string | null;
  badges: string[];
  intro: string;
  description: string;
  usageTitle: string;
  usageText: string;
  notFood: boolean;
  searchKeywords: string;
  seoTitle: string | null;
  seoDescription: string | null;
  createdAt: string;
  updatedAt: string;
  sizes: SizeRow[];
  photos: { src: string; alt: string }[];
};

const discount = (price: number, original: number | null) => (original ? Math.round((1 - price / original) * 100) : 0);

/** The shape the shop already uses in src/data/products.ts, plus stock and search engine data. */
function toProduct(row: ProductRow) {
  const sizes = row.sizes.map((size) => ({
    id: size.id,
    label: size.label,
    sku: size.sku,
    price: toRupees(size.pricePaise),
    originalPrice: size.originalPricePaise === null ? null : toRupees(size.originalPricePaise),
    discountPercent: discount(size.pricePaise, size.originalPricePaise),
    availability: availabilityOf(size),
  }));
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    localName: row.localName,
    category: row.category,
    categorySlug: row.categorySlug,
    sizes,
    image: imageUrl(row.image),
    photos: row.photos.map(({ src, alt }) => ({ src: imageUrl(src)!, alt })),
    badges: row.badges,
    intro: row.intro,
    description: row.description,
    usage: { title: row.usageTitle, text: row.usageText },
    notFood: row.notFood,
    searchKeywords: row.searchKeywords,
    canBuy: sizes.some(({ availability }) => availability.canBuy),
    updatedAt: row.updatedAt,
  };
}
export type Product = ReturnType<typeof toProduct>;

export const absoluteUrl = (src: string | null) => (src?.startsWith("/") ? env.STORE_URL + src : src);
const schemaAvailability: Record<AvailabilityStatus, string> = {
  in_stock: "InStock",
  low_stock: "LimitedAvailability",
  backorder: "BackOrder",
  preorder: "PreOrder",
  out_of_stock: "OutOfStock",
};

/** Title, description and structured data (schema.org) for the product page. */
export function seoOf(row: ProductRow, product: Product) {
  const canonical = `${env.STORE_URL}/shop/${row.slug}`;
  const images = [product.image, ...product.photos.map(({ src }) => src)].map(absoluteUrl).filter(Boolean);
  const description = row.seoDescription || row.intro;
  return {
    title: row.seoTitle || `${row.name} | Dear Pahad`,
    description,
    canonical,
    image: images[0] ?? null,
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "Product",
        name: row.name,
        ...(row.localName && { alternateName: row.localName }),
        description,
        image: images,
        category: row.category,
        brand: { "@type": "Brand", name: "dearpahad" },
        offers: product.sizes.map((size) => ({
          "@type": "Offer",
          name: `${row.name}, ${size.label}`,
          sku: size.sku,
          url: canonical,
          price: size.price.toFixed(2),
          priceCurrency: "INR",
          availability: `https://schema.org/${schemaAvailability[size.availability.status]}`,
          ...(size.availability.expectedDate && { availabilityStarts: size.availability.expectedDate }),
        })),
      },
      {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: [
          { name: "Home", item: `${env.STORE_URL}/` },
          { name: "Shop", item: `${env.STORE_URL}/shop` },
          { name: row.category, item: `${env.STORE_URL}/shop?category=${row.categorySlug}` },
          { name: row.name, item: canonical },
        ].map((entry, index) => ({ "@type": "ListItem", position: index + 1, ...entry })),
      },
    ],
  };
}

export type CategoryRow = {
  id: string;
  name: string;
  slug: string;
  description: string;
  image: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
};
export type Catalog = {
  rows: ProductRow[];
  products: Product[];
  /** Lower-case text the search looks through, in the order of `products`. */
  searchTexts: string[];
  categories: (Omit<CategoryRow, "seoTitle" | "seoDescription"> & { productCount: number; seo: { title: string; description: string } })[];
  oldSlugs: Map<string, string>;
};

async function loadCatalog(): Promise<Catalog> {
  const [found, categories, oldSlugs] = await Promise.all([
    db.rows<ProductRow>(
      `SELECT p.id, p.slug, p.name, p.local_name, c.name AS category, c.slug AS category_slug, p.image, p.badges, p.intro,
              p.description, p.usage_title, p.usage_text, p.not_food, p.search_keywords, p.seo_title, p.seo_description,
              p.created_at, p.updated_at,
              (SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'id', v.id, 'label', v.label, 'sku', v.sku, 'pricePaise', v.price_paise,
                        'originalPricePaise', v.original_price_paise, 'variantId', v.id, 'onHand', i.on_hand,
                        'reserved', i.reserved, 'waiting', i.waiting, 'lowStockThreshold', i.low_stock_threshold,
                        'salePolicy', i.sale_policy, 'oversellLimit', i.oversell_limit, 'expectedDate', i.expected_date)
                        ORDER BY v.position, v.price_paise), '[]')
                 FROM variants v JOIN inventory i ON i.variant_id = v.id WHERE v.product_id = p.id AND v.is_active) AS sizes,
              (SELECT coalesce(jsonb_agg(jsonb_build_object('src', f.src, 'alt', f.alt) ORDER BY f.position), '[]')
                 FROM product_photos f WHERE f.product_id = p.id) AS photos
         FROM products p JOIN categories c ON c.id = p.category_id
        WHERE p.status = 'active' AND c.is_active
        ORDER BY p.position, p.created_at`,
    ),
    db.rows<CategoryRow>(
      "SELECT id, name, slug, description, image, seo_title, seo_description FROM categories WHERE is_active ORDER BY position, name",
    ),
    db.rows<{ slug: string; now: string }>(
      "SELECT o.slug, p.slug AS now FROM product_old_slugs o JOIN products p ON p.id = o.product_id WHERE p.status = 'active'",
    ),
  ]);
  const rows = found.filter(({ sizes }) => sizes.length > 0);
  return {
    rows,
    products: rows.map(toProduct),
    searchTexts: rows.map(({ name, localName, category, intro, searchKeywords }) =>
      `${name} ${localName ?? ""} ${category} ${intro} ${searchKeywords}`.toLowerCase(),
    ),
    categories: categories.map(({ seoTitle, seoDescription, image, ...category }) => ({
      ...category,
      image: imageUrl(image),
      productCount: rows.filter(({ categorySlug }) => categorySlug === category.slug).length,
      seo: {
        title: seoTitle || `${category.name} | Dear Pahad`,
        description: seoDescription || category.description,
      },
    })),
    oldSlugs: new Map(oldSlugs.map(({ slug, now }) => [slug, now])),
  };
}

// The whole catalogue is small, so it stays in memory and lists, filters and searches need no database.
const cache = new Cache(shopSeconds, 1, true);
export const getCatalog = () => cache.get("catalog", loadCatalog);
/** After every change of products or stock. Open shop pages then load the catalogue again. */
export function forgetCatalog() {
  cache.clear();
  announceShopChange();
}

/** Changes with everything the shop shows, whoever changed it. */
export async function shopVersion() {
  const [{ products, categories }, settings] = await Promise.all([getCatalog(), getSettings()]);
  return createHash("sha256").update(JSON.stringify([products, categories, settings])).digest("base64url").slice(0, 16);
}

/** Number of typing mistakes between two words. Stops counting above `most`. */
function mistakes(a: string, b: string, most: number) {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (Math.min(...row) > most) return most + 1;
    previous = row;
  }
  return previous[b.length]!;
}

const wordsOf = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);

/** Same rule as the shop: every word has to appear somewhere. Only without any result are typing mistakes forgiven. */
export function searchProducts({ products, searchTexts }: Catalog, search: string) {
  const words = wordsOf(search).slice(0, 10);
  if (!words.length) return products;
  const exact = products.filter((_, index) => words.every((word) => searchTexts[index]!.includes(word)));
  const found = exact.length
    ? exact
    : products.filter((_, index) => {
        const known = wordsOf(searchTexts[index]!);
        return words.every((word) => {
          const most = word.length < 4 ? 0 : word.length < 7 ? 1 : 2;
          return searchTexts[index]!.includes(word) || known.some((other) => mistakes(word, other, most) <= most);
        });
      });
  // Matches in the name come first.
  const inName = ({ name, localName }: Product) => {
    const text = `${name} ${localName ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word)) ? 0 : 1;
  };
  return [...found].sort((a, b) => inName(a) - inName(b));
}

export type Sort = "featured" | "price-low" | "price-high" | "newest" | "name";
export function sortProducts(products: Product[], sort: Sort, rows: ProductRow[]) {
  const price = ({ sizes }: Product) => sizes[0]!.price;
  const created = ({ id }: Product) => rows.find((row) => row.id === id)!.createdAt;
  const by: Partial<Record<Sort, (a: Product, b: Product) => number>> = {
    "price-low": (a, b) => price(a) - price(b),
    "price-high": (a, b) => price(b) - price(a),
    newest: (a, b) => created(b).localeCompare(created(a)),
    name: (a, b) => a.name.localeCompare(b.name),
  };
  return by[sort] ? [...products].sort(by[sort]) : products;
}

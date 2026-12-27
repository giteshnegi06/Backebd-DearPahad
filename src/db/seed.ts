import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { toPaise } from "../lib/format.js";
import { hashPassword, passwordSchema } from "../lib/password.js";
import { email as emailSchema } from "../lib/schemas.js";
import { migrate } from "./migrate.js";
import { pool, transaction } from "./pool.js";

type SeedProduct = {
  slug: string;
  name: string;
  localName?: string;
  category: string;
  sizes: { label: string; price: number; originalPrice?: number; sku: string }[];
  image: string;
  photos?: { src: string; alt: string }[];
  badges: string[];
  intro: string;
  description: string;
  usage: { title: string; text: string };
  notFood?: boolean;
  paused?: boolean;
  searchKeywords: string;
};
type SeedCatalog = { categories: { name: string; slug: string }[]; products: SeedProduct[] };

/** Packs of every size to start with. They are only an example: count the real ones in the admin panel. */
const sampleStock = 50;

/**
 * Hill districts and islands, where parcels take longer. A first guess by postal region, to be compared
 * with the list of the courier.
 */
const remoteAreas: [prefix: string, label: string][] = [
  ["171", "Shimla"], ["172", "Kinnaur, Rampur"], ["175", "Mandi, Kullu, Lahaul"], ["176", "Kangra, Chamba"],
  ["18", "Jammu region"], ["19", "Kashmir and Ladakh"],
  ["2461", "Pauri Garhwal"], ["2464", "Chamoli, Rudraprayag"], ["2491", "Tehri, Uttarkashi"],
  ["2625", "Pithoragarh, Champawat"], ["2636", "Almora, Bageshwar"],
  ["737", "Sikkim"], ["744", "Andaman and Nicobar"], ["6825", "Lakshadweep"],
  ["790", "Arunachal Pradesh"], ["791", "Arunachal Pradesh"], ["792", "Arunachal Pradesh"], ["793", "Meghalaya"],
  ["794", "Meghalaya"], ["795", "Manipur"], ["796", "Mizoram"], ["797", "Nagaland"], ["798", "Nagaland"], ["799", "Tripura"],
];

/** Fills an empty shop with the catalogue of the website. What already exists is left alone. */
export async function seed(log: (text: string) => void = console.log) {
  const file = path.resolve(import.meta.dirname, "../../seed/catalog.json");
  const { categories, products } = JSON.parse(await readFile(file, "utf8")) as SeedCatalog;

  await transaction(async (tx) => {
    if (await tx.one("SELECT 1 FROM products LIMIT 1")) return log("Products exist already, the catalogue was not changed.");
    for (const [position, { name, slug }] of categories.entries())
      await tx.rows(
        "INSERT INTO categories (name, slug, image, position) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [name, slug, `/images/categories/${slug}.webp`, position],
      );
    for (const [position, p] of products.entries()) {
      const product = await tx.one<{ id: string }>(
        `INSERT INTO products (category_id, slug, name, local_name, image, badges, intro, description, usage_title, usage_text,
            not_food, status, position, search_keywords)
         SELECT id, $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 FROM categories WHERE name = $1 RETURNING id`,
        [
          p.category, p.slug, p.name, p.localName ?? null, p.image, p.badges, p.intro, p.description, p.usage.title,
          p.usage.text, p.notFood ?? false, p.paused ? "paused" : "active", position, p.searchKeywords,
        ],
      );
      await tx.rows(
        `INSERT INTO product_photos (product_id, src, alt, position)
         SELECT $1, src, alt, n FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS f(src, alt, n)`,
        [product!.id, (p.photos ?? []).map(({ src }) => src), (p.photos ?? []).map(({ alt }) => alt)],
      );
      await tx.rows(
        `WITH v AS (
           INSERT INTO variants (product_id, label, sku, price_paise, original_price_paise, position)
           SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::int[]) WITH ORDINALITY RETURNING id
         ), i AS (INSERT INTO inventory (variant_id, on_hand) SELECT id, $6 FROM v)
         INSERT INTO stock_movements (variant_id, type, quantity, on_hand_after, note)
         SELECT id, 'correction', $6, $6, 'Example stock. Please count the real packs.' FROM v`,
        [
          product!.id,
          p.sizes.map(({ label }) => label),
          p.sizes.map(({ sku }) => sku),
          p.sizes.map(({ price }) => toPaise(price)),
          p.sizes.map(({ originalPrice }) => (originalPrice ? toPaise(originalPrice) : null)),
          sampleStock,
        ],
      );
    }
    await tx.rows(
      `INSERT INTO delivery_rules (prefix, label, is_remote) SELECT *, true FROM unnest($1::text[], $2::text[]) ON CONFLICT DO NOTHING`,
      [remoteAreas.map(([prefix]) => prefix), remoteAreas.map(([, label]) => label)],
    );
    log(`Added ${categories.length} categories and ${products.length} products with ${sampleStock} example packs per size.`);
  });

  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return log("Set ADMIN_EMAIL and ADMIN_PASSWORD in .env to create the first admin.");
  const address = emailSchema.parse(ADMIN_EMAIL);
  const hash = await hashPassword(passwordSchema.parse(ADMIN_PASSWORD));
  await transaction(async (tx) => {
    const admin = await tx.one(
      `INSERT INTO users (email, name, role, password_hash) SELECT $1, 'Shop admin', 'admin', $2
        WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin') ON CONFLICT DO NOTHING RETURNING id`,
      [address, hash],
    );
    log(admin ? `Created the admin account ${address}.` : "An admin exists already.");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate();
  await seed();
  await pool.end();
}

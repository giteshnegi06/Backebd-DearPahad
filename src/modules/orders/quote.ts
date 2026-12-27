import { toPaise, toRupees } from "../../lib/format.js";
import { getCatalog } from "../catalog/catalog.service.js";
import { getSettings, type Settings } from "../settings/settings.service.js";

export type CartLine = { slug: string; size: string; quantity: number };

export const shippingPaise = (subtotal: number, settings: Settings) =>
  subtotal === 0 || subtotal >= toPaise(settings.freeShippingFrom) ? 0 : toPaise(settings.shippingFee);

/** Prices a cart with today's prices and stock. Lines that are no longer sold are listed in `removed`. */
export async function quote(lines: CartLine[]) {
  const [catalog, settings] = await Promise.all([getCatalog(), getSettings()]);
  const removed: CartLine[] = [];
  const priced = lines.flatMap((line) => {
    const product = catalog.products.find(({ slug }) => slug === line.slug);
    const size = product?.sizes.find(({ label }) => label === line.size);
    if (!product || !size) {
      removed.push(line);
      return [];
    }
    const { availability } = size;
    const missing = line.quantity > availability.maxQuantity;
    const waits = !missing && line.quantity > availability.shipsNow;
    return {
      slug: product.slug,
      name: product.name,
      image: product.image,
      size: size.label,
      sku: size.sku,
      quantity: line.quantity,
      price: size.price,
      originalPrice: size.originalPrice,
      lineTotal: toRupees(toPaise(size.price) * line.quantity),
      availability,
      /** Null while everything is fine. */
      problem: !missing
        ? null
        : availability.maxQuantity > 0
          ? `Only ${availability.maxQuantity} can be ordered right now.`
          : "Sold out.",
      waitsForStock: waits,
    };
  });
  const subtotal = priced.reduce((sum, { price, quantity }) => sum + toPaise(price) * quantity, 0);
  const shipping = shippingPaise(subtotal, settings);
  return {
    lines: priced,
    removed,
    count: priced.reduce((sum, { quantity }) => sum + quantity, 0),
    subtotal: toRupees(subtotal),
    shipping: toRupees(shipping),
    total: toRupees(subtotal + shipping),
    freeShippingFrom: settings.freeShippingFrom,
    missingForFreeShipping: Math.max(settings.freeShippingFrom - toRupees(subtotal), 0),
    canCheckout: priced.length > 0 && !removed.length && priced.every(({ problem }) => !problem),
  };
}

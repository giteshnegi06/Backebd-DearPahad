import { Router } from "express";
import { env } from "../../config/env.js";
import { escapeHtml } from "../../lib/format.js";
import { route } from "../../lib/route.js";
import { getCatalog } from "../catalog/catalog.service.js";

export const seoRoutes = Router();
const tag = "8. Search engines";
const pages = ["/", "/shop", "/about-us", "/shipping", "/returns", "/terms", "/track-order"];

route(seoRoutes, "", {
  method: "get",
  path: "/seo/sitemap.xml",
  tag,
  summary: "Sitemap of the shop",
  description: "Lists all pages and products on sale. Serve it as /sitemap.xml on the shop's own address.",
  access: "public",
  handler: async ({ res }) => {
    const { rows } = await getCatalog();
    const urls = [
      ...pages.map((path) => `<url><loc>${escapeHtml(env.STORE_URL + path)}</loc></url>`),
      ...rows.map(
        ({ slug, updatedAt }) =>
          `<url><loc>${escapeHtml(`${env.STORE_URL}/shop/${slug}`)}</loc><lastmod>${new Date(updatedAt).toISOString()}</lastmod></url>`,
      ),
    ];
    res
      .set("Cache-Control", "public, max-age=3600")
      .type("application/xml")
      .send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`,
      );
  },
});
route(seoRoutes, "", {
  method: "get",
  path: "/seo/robots.txt",
  tag,
  summary: "robots.txt of the shop",
  access: "public",
  handler: async ({ res }) => {
    res
      .set("Cache-Control", "public, max-age=3600")
      .type("text/plain")
      .send(`User-agent: *\nAllow: /\nDisallow: /account\nDisallow: /checkout\n\nSitemap: ${env.STORE_URL}/sitemap.xml\n`);
  },
});

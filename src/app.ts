import compression from "compression";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { Router } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import swaggerUi from "swagger-ui-express";
import { env, isProduction } from "./config/env.js";
import { db } from "./db/pool.js";
import { notFound } from "./lib/errors.js";
import { logger } from "./lib/logger.js";
import { openApi } from "./lib/openapi.js";
import { errorHandler, unknownRoute } from "./middleware/errors.js";
import { generalLimit } from "./middleware/rateLimits.js";
import { accountRoutes } from "./modules/account/account.routes.js";
import { adminInventoryRoutes } from "./modules/admin/inventory.routes.js";
import { adminOrderRoutes } from "./modules/admin/orders.routes.js";
import { adminProductRoutes } from "./modules/admin/products.routes.js";
import { adminShopRoutes } from "./modules/admin/shop.routes.js";
import { adminAuthRoutes, authRoutes } from "./modules/auth/auth.routes.js";
import { catalogRoutes } from "./modules/catalog/catalog.routes.js";
import { customerNotificationRoutes, staffNotificationRoutes } from "./modules/notifications/notifications.routes.js";
import { adminLiveRoutes, liveRoutes } from "./modules/live/live.routes.js";
import { orderRoutes } from "./modules/orders/orders.routes.js";
import { returnRoutes } from "./modules/returns/returns.routes.js";
import { seoRoutes } from "./modules/seo/seo.routes.js";
import { loadImage } from "./modules/uploads/images.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", env.TRUST_PROXY);
  app.use(pinoHttp({ logger, autoLogging: isProduction }));
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(compression());

  app.get("/", (_req, res) => void res.json({ name: "Dear Pahad API", status: "ok" }));
  app.get("/health", async (_req, res) => {
    await db.one("SELECT 1");
    res.json({ status: "ok" });
  });
  // The API itself does not belong into search results.
  app.get("/robots.txt", (_req, res) => void res.type("text/plain").send("User-agent: *\nDisallow: /api/\n"));
  app.get("/uploads/:name", async (req, res) => {
    const image = await loadImage(req.params.name, "public");
    if (!image) throw notFound("This file");
    // A new picture gets a new name, so this one never changes.
    res.set("Cache-Control", "public, max-age=31536000, immutable").type("image/webp").send(image);
  });

  if (env.ENABLE_DOCS) {
    // Swagger UI needs inline scripts and styles, which the strict rules of the API forbid.
    const relaxed = helmet({
      contentSecurityPolicy: {
        directives: { "script-src": ["'self'", "'unsafe-inline'"], "connect-src": ["'self'"], "upgrade-insecure-requests": null },
      },
    });
    for (const [path, part] of [["/api/docs/admin", "admin"], ["/api/docs", "shop"]] as const) {
      const document = openApi(part);
      app.get(`${path}.json`, (_req, res) => void res.json(document));
      app.use(
        path,
        relaxed,
        swaggerUi.serveFiles(document),
        swaggerUi.setup(document, {
          customSiteTitle: document.info.title,
          customCss: ".swagger-ui .topbar{display:none}",
          swaggerOptions: { docExpansion: "list", persistAuthorization: true, tryItOutEnabled: true, defaultModelsExpandDepth: -1 },
        }),
      );
    }
  }

  const api = Router();
  api.use(cors({ origin: [...env.STORE_ORIGINS, ...env.ADMIN_ORIGINS], credentials: true, maxAge: 86_400, exposedHeaders: ["Content-Disposition"] }));
  api.use((_req, res, next) => {
    // Answers can hold personal data, so nobody may keep them. Catalogue routes set their own rule.
    res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
    next();
  });
  api.use(generalLimit);
  api.use(express.json({ limit: "200kb" }));
  api.use(cookieParser());

  api.use("/auth", authRoutes);
  api.use("/admin/auth", adminAuthRoutes);
  for (const routes of [staffNotificationRoutes, adminProductRoutes, adminInventoryRoutes, adminOrderRoutes, adminShopRoutes, adminLiveRoutes])
    api.use("/admin", routes);
  for (const routes of [catalogRoutes, accountRoutes, orderRoutes, returnRoutes, customerNotificationRoutes, seoRoutes, liveRoutes])
    api.use(routes);
  app.use("/api/v1", api);

  app.use(unknownRoute);
  app.use(errorHandler);
  return app;
}

import { z } from "zod";
import { env } from "../config/env.js";
import { documentedRoutes, type DocumentedRoute } from "./route.js";

type Json = Record<string, unknown>;
const toJson = (schema: z.ZodType, io: "input" | "output"): Json => {
  const { $schema: _version, "~standard": _standard, ...json } = z.toJSONSchema(schema, {
    io,
    target: "openapi-3.0",
    unrepresentable: "any",
  }) as Json;
  return json;
};

const accessTexts: Record<DocumentedRoute["access"], string> = {
  public: "Open to everyone.",
  optional: "Works with or without signing in.",
  customer: "Needs the access token of a customer.",
  staff: "Needs the access token of staff or an admin.",
  admin: "Needs the access token of an admin.",
};
const errorRef = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

function operation(route: DocumentedRoute) {
  const parameters = (["params", "query"] as const).flatMap((where) => {
    if (!route[where]) return [];
    const { properties = {}, required = [] } = toJson(route[where], "input") as { properties: Record<string, Json>; required: string[] };
    return Object.entries(properties).map(([name, { description, ...schema }]) => ({
      name,
      in: where === "params" ? "path" : "query",
      required: where === "params" || required.includes(name),
      ...(description ? { description } : {}),
      schema,
    }));
  });
  const data = route.response ? toJson(route.response, "output") : {};
  const isText = /\.(xml|txt)$|export$|photos\/:photoId$/.test(route.path);
  return {
    tags: [route.tag],
    summary: route.summary,
    description: [route.description, `**${accessTexts[route.access]}**`].filter(Boolean).join("\n\n"),
    ...(route.access !== "public" && { security: [{ bearer: [] }, ...(route.access === "optional" ? [{}] : [])] }),
    ...(parameters.length && { parameters }),
    ...(route.body && { requestBody: { required: true, content: { "application/json": { schema: toJson(route.body, "input") } } } }),
    ...(route.files && {
      requestBody: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: { type: "object", properties: { [route.files]: { type: "array", items: { type: "string", format: "binary" } } } },
          },
        },
      },
    }),
    responses: {
      [route.status ?? 200]: isText
        ? { description: "The file" }
        : {
            description: "Success",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    success: { type: "boolean", example: true },
                    data: route.paged ? { type: "array", items: data } : data,
                    ...(route.paged && { meta: { $ref: "#/components/schemas/PageMeta" } }),
                  },
                },
              },
            },
          },
      ...((route.body || route.query || route.params) && { 400: errorRef("Something in the request is not valid") }),
      ...(route.access !== "public" && { 401: errorRef("Not signed in, or the token has expired") }),
      ...((route.access === "staff" || route.access === "admin") && { 403: errorRef("Not allowed") }),
    },
  };
}

const intro = {
  shop: `Everything the Dear Pahad website needs.

**Answers** look like \`{ "success": true, "data": … }\`, lists also have \`meta\` with page numbers. Errors look like \`{ "success": false, "error": { "code", "message", "details" } }\`. Show \`message\` to people, use \`code\` in the program.

**Signing in:** the access token is valid for 1 day and goes into the header \`Authorization: Bearer …\`. The refresh token is valid for 7 days and lives in an httpOnly cookie, so requests to /auth need \`credentials: "include"\`.

**Prices** are in rupees. **Times** are ISO 8601 in UTC.

**Live updates:** ask /shop-version, and /updates for signed-in customers, every few seconds and load again what has changed. The website does this.

Where the API is a server of its own, not on Vercel, the same news also come through Socket.IO at the same address: \`io(API_URL, { auth: { token: accessToken } })\`.

| Event | Content | When |
| --- | --- | --- |
| notification:new | a notification | something new for this person |
| notification:unread | { unread } | read on another tab or device |
| order:updated | { number, status, paymentStatus } | load the order again |
| shop:changed | nothing | products, stock or settings changed: load /products and /config again |

Visitors who are not signed in connect with \`auth: { audience: "visitor" }\` and only get shop:changed.`,
  admin: `Everything the admin panel needs. Sign in under /admin/auth/login; tokens of customers do not work here.

**Live updates:** ask /admin/updates every few seconds. Outside Vercel, live events also come through Socket.IO: \`io(API_URL, { auth: { token: accessToken, audience: "admin" } })\`. Besides the events of the shop there is **inventory:changed** { variantIds }.`,
};

/** Written from the same rules that check the requests, so the documentation is always up to date. */
export function openApi(part: "shop" | "admin") {
  const paths: Record<string, Json> = {};
  for (const route of documentedRoutes) {
    if (route.fullPath.startsWith("/admin") !== (part === "admin")) continue;
    const path = route.fullPath.replace(/:(\w+)/g, "{$1}");
    (paths[path] ??= {})[route.method] = operation(route);
  }
  const tags = [...new Set(Object.values(paths).flatMap((path) => Object.values(path).map((o) => (o as { tags: string[] }).tags[0]!)))].sort();
  return {
    openapi: "3.0.3",
    info: { title: part === "shop" ? "Dear Pahad: Shop API" : "Dear Pahad: Admin API", version: "1.0.0", description: intro[part] },
    servers: [{ url: `${env.API_URL}/api/v1` }],
    tags: tags.map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
      schemas: {
        Error: {
          type: "object",
          properties: {
            success: { type: "boolean", example: false },
            error: {
              type: "object",
              properties: {
                code: { type: "string", example: "VALIDATION_ERROR" },
                message: { type: "string", example: "Enter a valid 6-digit PIN code" },
                details: {},
              },
            },
          },
        },
        PageMeta: {
          type: "object",
          properties: Object.fromEntries(["page", "limit", "total", "pages"].map((name) => [name, { type: "integer" }])),
        },
      },
    },
  };
}

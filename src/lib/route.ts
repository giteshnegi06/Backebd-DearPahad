import type { Request, RequestHandler, Response, Router } from "express";
import { z } from "zod";
import { isTest } from "../config/env.js";
import { type Access, authenticate, type SignedIn } from "../middleware/auth.js";
import { badRequest } from "./errors.js";

type Shape = z.ZodType | undefined;
type Out<T extends Shape> = T extends z.ZodType ? z.output<T> : undefined;
type UserFor<A extends Access> = A extends "public" ? undefined : A extends "optional" ? SignedIn | undefined : SignedIn;

export type RouteInput<A extends Access, P extends Shape, Q extends Shape, B extends Shape> = {
  user: UserFor<A>;
  params: Out<P>;
  query: Out<Q>;
  body: Out<B>;
  req: Request;
  res: Response;
};

type RouteOptions<A extends Access, P extends Shape, Q extends Shape, B extends Shape, R extends Shape> = {
  method: "get" | "post" | "put" | "patch" | "delete";
  path: string;
  /** Heading in the documentation. */
  tag: string;
  summary: string;
  description?: string;
  /** public: anyone · optional: anyone, signed in or not · customer · staff (admins too) · admin */
  access: A;
  params?: P;
  query?: Q;
  body?: B;
  /** What "data" holds. The tests check that the answer really looks like this. */
  response?: R;
  paged?: boolean;
  /** Pictures sent as multipart/form-data. */
  files?: string;
  status?: number;
  before?: RequestHandler[];
  handler: (input: RouteInput<A, P, Q, B>) => Promise<unknown>;
};

export type DocumentedRoute = Omit<
  RouteOptions<Access, Shape, Shape, Shape, Shape>,
  "handler" | "before"
> & { fullPath: string };
export const documentedRoutes: DocumentedRoute[] = [];

export type Page<T> = { items: T[]; meta: { page: number; limit: number; total: number; pages: number } };
export const pageOf = <T>(items: T[], total: number, { page, limit }: { page: number; limit: number }): Page<T> => ({
  items,
  meta: { page, limit, total, pages: Math.ceil(total / limit) },
});

function check(schema: Shape, value: unknown, where: string) {
  if (!schema) return undefined;
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  throw badRequest(
    "VALIDATION_ERROR",
    result.error.issues[0]?.message ?? "Please check what you entered.",
    result.error.issues.map((issue) => ({ field: issue.path.join(".") || where, message: issue.message })),
  );
}

/** Adds one endpoint: checks access and input, wraps the answer, and adds it to the documentation. */
export function route<
  A extends Access,
  P extends Shape = undefined,
  Q extends Shape = undefined,
  B extends Shape = undefined,
  R extends Shape = undefined,
>(router: Router, base: string, options: RouteOptions<A, P, Q, B, R>) {
  const { method, path, access, handler, before = [], status = 200, response, paged } = options;
  const { handler: _handler, before: _before, ...documented } = options;
  documentedRoutes.push({ ...(documented as unknown as DocumentedRoute), fullPath: base + path });

  router[method](path, authenticate(access), ...before, async (req, res) => {
    const result = await handler({
      user: req.signedIn as UserFor<A>,
      params: check(options.params, req.params, "params") as Out<P>,
      query: check(options.query, req.query, "query") as Out<Q>,
      body: check(options.body, req.body, "body") as Out<B>,
      req,
      res,
    });
    if (res.headersSent) return;
    const { items, meta } = (paged ? result : { items: result }) as Page<unknown>;
    if (isTest && response) {
      // z.strictObject would make every schema longer, so only missing and wrong fields are found.
      const outcome = (paged ? z.array(response) : response).safeParse(JSON.parse(JSON.stringify(items ?? null)));
      if (!outcome.success)
        throw new Error(`${method} ${base}${path} answers differently than documented:\n${z.prettifyError(outcome.error)}`);
    }
    res.status(status).json({ success: true, data: items ?? null, ...(paged && { meta }) });
  });
}

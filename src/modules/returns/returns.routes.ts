import { Router } from "express";
import { z } from "zod";
import { badRequest } from "../../lib/errors.js";
import { route } from "../../lib/route.js";
import { idParams, text, uuid } from "../../lib/schemas.js";
import { uploadLimit } from "../../middleware/rateLimits.js";
import { receiveImages } from "../uploads/images.js";
import * as returns from "./returns.service.js";

export const reasons = z.enum(["damaged", "spoiled", "wrong_item", "missing_item", "not_as_described"]);
const request = z.object({
  id: uuid,
  orderNumber: z.string(),
  reason: reasons,
  reasonText: z.string(),
  details: z.string(),
  wanted: z.enum(["replacement", "refund"]),
  status: z.enum(["requested", "approved", "rejected", "completed"]),
  outcome: z.enum(["replacement", "refund"]).nullable(),
  staffNote: z.string().nullable(),
  replacementNumber: z.string().nullable(),
  value: z.number(),
  items: z.array(z.object({ itemId: uuid, name: z.string(), size: z.string(), quantity: z.number() })),
  photoCount: z.number(),
  createdAt: z.string(),
});

export const returnRoutes = Router();
const tag = "6. Returns & refunds";
route(returnRoutes, "", {
  method: "post",
  path: "/orders/:number/returns",
  tag,
  summary: "Report a problem with a delivered order",
  description: "Possible within 48 hours after delivery (canReportProblem on the order).",
  access: "customer",
  params: z.object({ number: z.string().trim().toUpperCase().max(20) }),
  body: z.object({
    reason: reasons,
    details: text(1000, 10).meta({ example: "The jar arrived with a cracked lid." }),
    wanted: z.enum(["replacement", "refund"]),
    items: z
      .array(z.object({ itemId: uuid.describe("id of the order's item"), quantity: z.number().int().min(1).max(10) }))
      .min(1)
      .max(50)
      .refine((items) => new Set(items.map(({ itemId }) => itemId)).size === items.length, "An item appears twice"),
  }),
  response: request,
  status: 201,
  handler: ({ user, params, body }) => returns.report(user, params.number, body),
});
route(returnRoutes, "", {
  method: "post",
  path: "/returns/:id/photos",
  tag,
  summary: "Add photos to a report",
  description: "Up to 5 pictures of 8 MB each, as form field “photos”.",
  access: "customer",
  before: [uploadLimit, receiveImages("photos", 5)],
  files: "photos",
  params: idParams,
  response: request,
  status: 201,
  handler: ({ user, params, req }) => {
    const files = (req.files ?? []) as Express.Multer.File[];
    if (!files.length) throw badRequest("NO_PHOTO", "Please choose a photo.");
    return returns.addPhotos(user.id, params.id, files.map(({ buffer }) => buffer));
  },
});
route(returnRoutes, "", {
  method: "get",
  path: "/returns",
  tag,
  summary: "My reports",
  access: "customer",
  response: z.array(request),
  handler: ({ user }) => returns.ofUser(user.id),
});

import type { ErrorRequestHandler, RequestHandler } from "express";
import multer from "multer";
import { isTest } from "../config/env.js";
import { ApiError, badRequest, conflict, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";

export const unknownRoute: RequestHandler = () => {
  throw notFound("This address");
};

/** Turns errors of libraries into ones the client can understand. */
function translate(error: unknown): ApiError | undefined {
  if (error instanceof ApiError) return error;
  if (error instanceof multer.MulterError)
    return badRequest("UPLOAD_ERROR", error.code === "LIMIT_FILE_SIZE" ? "A picture is larger than 8 MB." : error.message);
  const { code, type, constraint, status } = error as Record<string, unknown>;
  if (type === "entity.parse.failed") return badRequest("INVALID_JSON", "The request is not valid JSON.");
  if (type === "entity.too.large") return new ApiError(413, "TOO_LARGE", "The request is too large.");
  if (code === "23505") return conflict("ALREADY_EXISTS", "This already exists.", { constraint });
  if (code === "23503") return conflict("IN_USE", "This is still used elsewhere or no longer exists.", { constraint });
  if (status === 404) return notFound("This file");
  if (typeof status === "number" && status >= 400 && status < 500)
    return new ApiError(status, "BAD_REQUEST", "The request could not be read.");
  return undefined;
}

export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error);
  const known = translate(error);
  if (!known) {
    logger.error({ err: error, path: req.path }, "Request failed");
    if (isTest) console.error(error);
  }
  const { status, code, message, details } =
    known ?? new ApiError(500, "SERVER_ERROR", "Something went wrong. Please try again.");
  res.status(status).json({ success: false, error: { code, message, ...(details !== undefined && { details }) } });
};

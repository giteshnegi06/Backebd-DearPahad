/** An error the client may see. Everything else becomes a plain "something went wrong". */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
  new ApiError(400, code, message, details);
export const unauthorized = (code = "UNAUTHORIZED", message = "Please sign in.") =>
  new ApiError(401, code, message);
export const forbidden = (message = "You are not allowed to do this.") => new ApiError(403, "FORBIDDEN", message);
export const notFound = (what: string) => new ApiError(404, "NOT_FOUND", `${what} was not found.`);
export const conflict = (code: string, message: string, details?: unknown) =>
  new ApiError(409, code, message, details);
export const tooMany = (message: string) => new ApiError(429, "TOO_MANY_REQUESTS", message);

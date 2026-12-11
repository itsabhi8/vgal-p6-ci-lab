// Maps data-layer errors (Postgres SQLSTATE, forwarded by PostgREST) to HTTP responses. Client messages are
// generic and never include database text: no schema details, constraint names or SQL leak to callers.
import { StoreError } from "./store";

export type HttpError = { status: number; code: string; message: string };

const BY_SQLSTATE: Record<string, Omit<HttpError, "code">> = {
  "42501": {
    status: 403,
    message: "You do not have permission to perform this action.",
  },
  P0002: { status: 404, message: "Not found." },
  PGRST116: { status: 404, message: "Not found." },
  "23505": {
    status: 409,
    message: "A record with these values already exists.",
  },
  "23503": {
    status: 400,
    message: "A referenced record does not exist in this organization.",
  },
  "23514": { status: 400, message: "The data violates a business rule." },
  "23502": { status: 400, message: "A required value is missing." },
  "22P02": { status: 400, message: "A value has an invalid format." },
  "22001": { status: 400, message: "A value is too long." },
  "22003": { status: 400, message: "A number is out of range." },
  "22023": { status: 400, message: "A parameter is invalid." },
};

export function toHttpError(e: unknown): HttpError {
  const err = StoreError.from(e);
  const known = BY_SQLSTATE[err.code];
  if (known) return { ...known, code: err.code };
  return { status: 500, code: "INTERNAL", message: "Something went wrong." };
}

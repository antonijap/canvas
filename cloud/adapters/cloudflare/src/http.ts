// Small HTTP helpers shared by the router and the Durable Objects. Every JSON answer is no-store and nosniff.

import type { ErrorCode } from "../../../protocol.ts";

export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode | string;
  readonly extra?: Record<string, unknown>;
  constructor(status: number, code: ErrorCode | string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}
export function failure(status: number, code: ErrorCode | string, message: string, extra: Record<string, unknown> = {}): Response {
  const headers: Record<string, string> = {};
  if (Number.isSafeInteger(extra.retryAfterSec)) headers["retry-after"] = String(extra.retryAfterSec);
  return json(status, { code, message, ...extra }, headers);
}
export const fail = (status: number, code: ErrorCode | string, message: string, extra?: Record<string, unknown>): never => {
  throw new HttpError(status, code, message, extra);
};

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const uuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export function sinceValue(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, "invalid", "since must be a nonnegative integer");
  return n;
}

/** The whole body, refused past `limit` bytes (a declared length past it is refused before reading). */
export async function readBytes(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "quota", "Request body is too large");
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); throw new HttpError(413, "quota", "Request body is too large"); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Bounded JSON, so one request cannot take the isolate's memory. */
export async function readJson(request: Request, limit: number): Promise<any> {
  const bytes = await readBytes(request, limit);
  if (!bytes.length) throw new HttpError(400, "invalid", "JSON body required");
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new HttpError(400, "invalid", "Invalid JSON"); }
}

/** An error thrown anywhere in a route, as its answer. Unknown errors say nothing about themselves. */
export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return failure(e.status, e.code, e.message, e.extra);
  const x = e as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (x && typeof x.status === "number" && typeof x.code === "string") return failure(x.status, x.code, String(x.message ?? ""));
  return failure(500, "server", "Could not process request");
}

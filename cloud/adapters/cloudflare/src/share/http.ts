// Body reading and JSON answers for the share routes.

export class ShareHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export const json = (body: unknown, status = 200, headers?: HeadersInit) => {
  const h = new Headers(headers);
  h.set("content-type", "application/json; charset=utf-8");
  h.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: h });
};

/** The body as bytes, refusing (413) past `max` without buffering more than `max`. */
export async function readAtMost(req: Request, max: number): Promise<Uint8Array> {
  const length = Number(req.headers.get("content-length") ?? "0");
  if (length > max) throw new ShareHttpError(413, "quota", "Request body is too large");
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); throw new ShareHttpError(413, "quota", "Request body is too large"); }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

export async function readJsonAtMost(req: Request, max: number): Promise<unknown> {
  const bytes = await readAtMost(req, max);
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new ShareHttpError(400, "invalid", "Invalid JSON"); }
}

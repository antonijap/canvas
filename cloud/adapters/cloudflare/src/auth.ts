// Tokens and codes (port of cloud/adapters/mac/host.ts:52-74 to WebCrypto). A secret is
// `<kind>_<16 hex id>.<43 base64url>`: the id finds the row, the whole is compared by its SHA-256 in constant time.

export type SecretKind = "ccd" | "ccj";

const SECRET: Record<SecretKind, RegExp> = {
  ccd: /^ccd_([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/,
  ccj: /^ccj_([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/,
};

export function parseSecret(kind: SecretKind, s: unknown): { id: string; secret: string } | null {
  if (typeof s !== "string") return null;
  const m = SECRET[kind].exec(s);
  return m ? { id: m[1], secret: s } : null;
}

const hex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), x => x.toString(16).padStart(2, "0")).join("");
const base64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function newSecret(kind: SecretKind): string {
  return `${kind}_${hex(crypto.getRandomValues(new Uint8Array(8)))}.${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], h => parseInt(h, 16));

/** Whether `secret` hashes to `stored` (64 hex). Constant time in the secret. */
export async function sameHash(stored: unknown, secret: string): Promise<boolean> {
  const mine = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
  const ok = typeof stored === "string" && /^[0-9a-f]{64}$/.test(stored);
  // A malformed stored value still costs one comparison, against itself, and answers false.
  const theirs = ok ? fromHex(stored) : mine;
  return crypto.subtle.timingSafeEqual(theirs, mine) && ok;
}

/** The bearer token of a request, or null. */
export function bearer(request: Request): string | null {
  const m = /^Bearer ([A-Za-z0-9_.-]{1,200})$/.exec(request.headers.get("authorization") ?? "");
  return m ? m[1] : null;
}

/** A label the owner typed for a person: one line, 1 to 120 characters. */
export function cleanLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s && s.length <= 120 ? s : null;
}

/** A device name the joining Mac sent (a string, or { name }): one line, at most 60 characters. */
export function deviceName(raw: unknown): string {
  const name = raw && typeof raw === "object" ? (raw as { name?: unknown }).name : raw;
  return (cleanLabel(name) ?? "A Mac").slice(0, 60);
}

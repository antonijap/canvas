// The unlock cookie of a password link: __Host-s<id>=<exp>.<HMAC(COOKIE_KEY, id|gen|exp)>, Secure, HttpOnly,
// SameSite=Lax, Path=/, valid 7 days. Bound to the share's gen, so a password change or a widening kills it.
import { hmac, sameText } from "./bytes.ts";

export const COOKIE_DAYS = 7;
const MAX_AGE = COOKIE_DAYS * 86400;

export const cookieName = (id: string) => `__Host-s${id}`;

export async function makeCookie(key: string, id: string, gen: number, nowMs: number): Promise<{ value: string; maxAge: number }> {
  const exp = Math.floor(nowMs / 1000) + MAX_AGE;
  return { value: `${exp}.${await hmac(key, `${id}|${gen}|${exp}`)}`, maxAge: MAX_AGE };
}

export async function checkCookie(key: string, id: string, gen: number, value: string | null, nowMs: number): Promise<boolean> {
  if (!value || value.length > 100) return false;
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!m) return false;
  const exp = Number(m[1]), now = Math.floor(nowMs / 1000);
  if (exp <= now || exp > now + MAX_AGE + 60) return false;
  return sameText(m[2], await hmac(key, `${id}|${gen}|${exp}`));
}

/** The raw value of this share's cookie in a Cookie header, or null. */
export function readCookie(header: string | null, id: string): string | null {
  if (!header) return null;
  const name = cookieName(id) + "=";
  for (const part of header.split(";")) {
    const p = part.trim();
    if (p.startsWith(name)) return p.slice(name.length);
  }
  return null;
}

export const setCookie = (id: string, value: string, maxAge: number) =>
  `${cookieName(id)}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;

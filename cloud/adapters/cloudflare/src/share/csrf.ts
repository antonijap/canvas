// The CSRF token both public POSTs need: HMAC(COOKIE_KEY, csrf|shareId|gen|day). The page embeds it; a token from
// the UTC day before still works, so a page left open over midnight can post. A gen bump kills old tokens.
import { hmac, sameText, utcDay } from "./bytes.ts";

export const csrfToken = (key: string, id: string, gen: number, nowMs: number) =>
  hmac(key, `csrf|${id}|${gen}|${utcDay(nowMs)}`);

export async function checkCsrf(key: string, id: string, gen: number, token: unknown, nowMs: number): Promise<boolean> {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const today = sameText(token, await csrfToken(key, id, gen, nowMs));
  const yesterday = sameText(token, await csrfToken(key, id, gen, nowMs - 86400_000));
  return today || yesterday;
}

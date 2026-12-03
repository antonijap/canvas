// Link passwords: PBKDF2-SHA256 over the password, with a 16-byte random salt followed by the Worker's PEPPER secret,
// so a copy of the Share DO's rows alone cannot be brute forced.
//
// Iterations: 100,000, the most deployed workerd accepts. test/pbkdf2-bench.test.ts measures it in the DO runtime:
// about 6 ms per verify on an Apple M-series Mac (2026-12). The real run on a deployed Worker re-measures it (spec
// v5.1 #10); if it goes over budget, lower PBKDF2_ITERATIONS. Each stored row keeps its own iteration count, so old
// verifiers keep working after a change. Unlock attempts are counted in the Share DO before this runs.
import { b64url, fromB64url, sameBytes } from "./bytes.ts";

export const PBKDF2_ITERATIONS = 100_000;
/** Longer passwords are refused before hashing. */
export const PASSWORD_MAX_CHARS = 256;

export type StoredPassword = { salt: string; verifier: string; iterations: number };

async function derive(password: string, pepper: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  if (!pepper) throw new Error("PEPPER is not configured");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const pep = enc.encode(pepper);
  const salted = new Uint8Array(salt.byteLength + pep.byteLength);
  salted.set(salt);
  salted.set(pep, salt.byteLength);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salted, iterations }, key, 256));
}

export async function hashPassword(password: string, pepper: string, iterations = PBKDF2_ITERATIONS): Promise<StoredPassword> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64url(salt), verifier: b64url(await derive(password, pepper, salt, iterations)), iterations };
}

export async function verifyPassword(password: string, pepper: string, stored: StoredPassword): Promise<boolean> {
  const salt = fromB64url(stored.salt), want = fromB64url(stored.verifier);
  if (!salt || !want || !Number.isSafeInteger(stored.iterations) || stored.iterations < 1 || stored.iterations > 100_000) return false;
  return sameBytes(await derive(password, pepper, salt, stored.iterations), want);
}

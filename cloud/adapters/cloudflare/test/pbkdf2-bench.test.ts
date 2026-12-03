import { expect, it } from "vitest";
import { hashPassword, PBKDF2_ITERATIONS, verifyPassword } from "../src/share/password.ts";

const pepper = "test-pepper-0123456789abcdef0123456789abcdef";

it("picks at most the 100,000 PBKDF2 iterations deployed workerd allows", () => {
  expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(100_000);
  expect(PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(50_000);
});

it("verifies one password in well under 150 ms of CPU in the DO runtime", async () => {
  const stored = await hashPassword("correct horse", pepper);
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    expect(await verifyPassword("correct horse", pepper, stored)).toBe(true);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  console.log(`PBKDF2-SHA256 x ${PBKDF2_ITERATIONS}: median ${times[2].toFixed(1)} ms, max ${times[4].toFixed(1)} ms`);
  expect(times[2]).toBeLessThan(150);
});

it("refuses a wrong password and the right one under another pepper", async () => {
  const stored = await hashPassword("correct horse", pepper);
  expect(await verifyPassword("correct hors", pepper, stored)).toBe(false);
  expect(await verifyPassword("correct horse", pepper + "x", stored)).toBe(false);
});

it("salts each hash, so the same password gives a different verifier", async () => {
  const [a, b] = [await hashPassword("same", pepper), await hashPassword("same", pepper)];
  expect(a.salt).not.toBe(b.salt);
  expect(a.verifier).not.toBe(b.verifier);
  expect(a.iterations).toBe(PBKDF2_ITERATIONS);
});

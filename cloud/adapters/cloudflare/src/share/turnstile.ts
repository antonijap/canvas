// Turnstile, when the installer configured it (TURNSTILE_SECRET): the comment's token is checked with Cloudflare's
// siteverify before the comment goes on. No secret means no check.
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export async function verifyTurnstile(secret: string, token: unknown, ip: string | null): Promise<boolean> {
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  const form = new FormData();
  form.set("secret", secret);
  form.set("response", token);
  if (ip) form.set("remoteip", ip);
  try {
    const response = await fetch(SITEVERIFY, { method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return false;
    const answer = await response.json<{ success?: unknown }>();
    return answer.success === true;
  } catch { return false; }
}

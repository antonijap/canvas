// Turnstile, when the installer configured it (TURNSTILE_SECRET): the comment's token is checked with Cloudflare's
// siteverify in the Worker (public.ts), before the comment rate limit, so a failed check never locks a person out.
// No secret means no check. The guest's address is not sent: on a phone it can change between the check and the
// comment. Redirects are not followed ("manual": the Workers runtime refuses "error"). A failure keeps Cloudflare's error codes, so the answer says which check failed.
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type TurnstileResult = { ok: true } | { ok: false; codes: string[] };

export async function verifyTurnstile(secret: string, token: unknown): Promise<TurnstileResult> {
  if (typeof token !== "string" || !token) return { ok: false, codes: ["missing-input-response"] };
  if (token.length > 2048) return { ok: false, codes: ["invalid-input-response"] };
  const form = new FormData();
  form.set("secret", secret);
  form.set("response", token);
  try {
    const response = await fetch(SITEVERIFY, { method: "POST", body: form, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return { ok: false, codes: [`http-${response.status}`] };
    const answer = await response.json<{ success?: unknown; "error-codes"?: unknown }>();
    if (answer.success === true) return { ok: true };
    const codes = Array.isArray(answer["error-codes"]) ? answer["error-codes"].filter((c): c is string => typeof c === "string" && /^[a-z0-9-]{1,40}$/.test(c)).slice(0, 4) : [];
    return { ok: false, codes: codes.length ? codes : ["unknown"] };
  } catch { return { ok: false, codes: ["unreachable"] }; }
}

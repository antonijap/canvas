// Server-built HTML for the public link pages. Every value is escaped; no inline script or style (the CSP allows
// only 'self'), so all pages load /_s/viewer.css and only the viewer loads /_s/viewer.js.

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ESC[c]);

function shell(title: string, body: string, bodyClass: string, extraHead = "") {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/_s/viewer.css">
${extraHead}</head>
<body class="${bodyClass}">
${body}
</body>
</html>
`;
}

/** The one page for unknown, revoked, expired, private and wrong-generation links: always the same bytes. */
export const NOT_FOUND_PAGE = shell("Link not available", `<main class="card">
<h1>This link is not available</h1>
<p>It may have been turned off, or the address is not complete.</p>
</main>`, "notice");

export function busyPage(plan: "busy" | "503"): string {
  const line = plan === "busy" ? "This link is busy until 00:00 UTC" : "This link is busy";
  return shell("Link busy", `<main class="card">
<h1>${line}</h1>
<p>${plan === "busy" ? "It has had many visits today. Try again after midnight UTC." : "Try again in a little while."}</p>
</main>`, "notice");
}

export type PasswordState = "ask" | "wrong" | "limited";

export function passwordPage(id: string, csrf: string, state: PasswordState): string {
  const note = state === "wrong" ? `<p class="error" role="alert">That password is not right.</p>`
    : state === "limited" ? `<p class="error" role="alert">Too many tries. Try again in an hour.</p>` : "";
  return shell("Password needed", `<main class="card">
<h1>This link needs a password</h1>
<form method="post" action="/s/${escapeHtml(id)}/unlock" class="unlock">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="password" name="password" aria-label="Password" placeholder="Password" maxlength="256" required autofocus autocomplete="current-password">
${note}<button type="submit" class="primary">Open</button>
</form>
</main>`, "notice");
}

export function viewerPage(id: string, csrf: string, turnstile: boolean): string {
  const head = turnstile ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>\n` : "";
  return shell("Shared design", `<div id="app" data-share="${escapeHtml(id)}" data-csrf="${escapeHtml(csrf)}"></div>
<noscript><main class="card"><h1>This page needs JavaScript</h1></main></noscript>
<script src="/_s/viewer.js" defer></script>`, "viewer", head);
}

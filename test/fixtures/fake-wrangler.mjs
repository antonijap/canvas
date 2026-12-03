// A stand-in for wrangler's CLI in test/cloudflare-auth.test.ts. It finds its config folder the way wrangler 4 does
// (getGlobalConfigPath: ~/.wrangler when that folder exists, else $XDG_CONFIG_HOME/.wrangler, else
// ~/Library/Preferences/.wrangler) and writes config/default.toml in the format wrangler writes. Nothing here touches
// the network. The test copies this file with its own mode and log path in place of the two constants below.
//
// Modes: allow, deny, hang, evil-url, refresh-fail, refresh-same.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mode = "allow";
const logFile = "";
const argv = process.argv.slice(2);
const home = os.homedir();
const legacy = path.join(home, ".wrangler");
const configDir = fs.existsSync(legacy) && fs.statSync(legacy).isDirectory()
  ? legacy
  : path.join(process.env.XDG_CONFIG_HOME || path.join(home, "Library", "Preferences"), ".wrangler");
const file = path.join(configDir, "config", "default.toml");

const pick = ["HOME", "XDG_CONFIG_HOME", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "WRANGLER_CLIENT_ID", "CLOUDFLARE_AUTH_USE_KEYRING", "WRANGLER_SEND_METRICS"];
const seen = { argv, pid: process.pid, cwd: process.cwd(), file, env: Object.fromEntries(pick.map((k) => [k, process.env[k] ?? null])), before: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null };
if (logFile) fs.appendFileSync(logFile, JSON.stringify(seen) + "\n");

const q = (s) => JSON.stringify(s);
const write = (c) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `oauth_token = ${q(c.token)}\nexpiration_time = ${q(c.expiry)}\nrefresh_token = ${q(c.refresh)}\nscopes = [ ${c.scopes.map(q).join(", ")} ]\n`, { mode: 0o600 });
};
const read = () => {
  if (!fs.existsSync(file)) return null;
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^(\w+) = (".*")$/.exec(line);
    if (m) out[m[1]] = JSON.parse(m[2]);
  }
  return out;
};
const LINK = "https://dash.cloudflare.com/oauth2/auth?response_type=code&client_id=wrangler-client&redirect_uri=http%3A%2F%2Flocalhost%3A8976%2Foauth%2Fcallback&scope=account%3Aread%20offline_access&state=abc&code_challenge=xyz&code_challenge_method=S256";

if (argv[0] === "login") {
  console.log("Attempting to login via OAuth...");
  if (mode === "evil-url") {
    console.log("Visit this link to authenticate: https://dash.cloudflare.com.evil.example/oauth2/auth?x=1");
    setTimeout(() => process.exit(0), 50);
  } else {
    console.log(`Visit this link to authenticate: ${LINK}`);
    if (mode === "hang") setInterval(() => {}, 1000);
    else if (mode === "deny") setTimeout(() => {
      console.error("✘ [ERROR] Error: Consent denied. You must grant consent to Wrangler in order to login.\nIf you don't want to do this consider passing an API token via the `CLOUDFLARE_API_TOKEN` environment variable");
      process.exit(1);
    }, 50);
    else setTimeout(() => {
      const i = argv.indexOf("--scopes");
      const scopes = i < 0 ? [] : argv.slice(i + 1).filter((a) => !a.startsWith("--"));
      write({ token: "oauthAccessToken_" + "a".repeat(30), refresh: "oauthRefreshToken_" + "r".repeat(30), expiry: new Date(Date.now() + 3600_000).toISOString(), scopes: [...scopes, "offline_access"] });
      console.log("Successfully logged in.");
      process.exit(0);
    }, 50);
  }
} else if (argv[0] === "whoami") {
  const c = read();
  if (!c?.oauth_token) { console.log("You are not authenticated. Please run `wrangler login`."); process.exit(1); }
  if (new Date() >= new Date(c.expiration_time)) {
    if (mode === "refresh-fail") { console.log("You are not authenticated. Please run `wrangler login`."); process.exit(1); }
    if (mode !== "refresh-same") write({ token: "oauthFreshToken_" + "f".repeat(30), refresh: "oauthRefreshToken2_" + "s".repeat(30), expiry: new Date(Date.now() + 3600_000).toISOString(), scopes: [] });
  }
  console.log(JSON.stringify({ loggedIn: true }));
  process.exit(0);
} else {
  console.log("4.163.0");
}

#!/bin/sh
# Builds the Cloudflare Cloud Worker bundle the app ships and installs: cloud/adapters/cloudflare/dist with the bundled
# modules and dist/worker.json (WorkerBundleManifest, cloud/protocol-share.ts): version, compatibility_date, main
# module and every module's type and SHA-256. Wrangler's dry run bundles (its own esbuild); nothing is deployed.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="$ROOT/cloud/adapters/cloudflare"
cd "$PKG"
rm -rf dist
pnpm exec wrangler deploy --dry-run --outdir dist >/dev/null
[ -f dist/index.js ] || { echo "build-cloudflare-worker: no dist/index.js" >&2; exit 1; }
# Sourcemaps and wrangler's notes are not modules.
find dist -type f \( -name '*.map' -o -name 'README.md' \) -delete
node --input-type=module - "$PKG" <<'JS'
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
const pkg = process.argv[2];
const dist = path.join(pkg, "dist");
const fail = (m) => { console.error("build-cloudflare-worker: " + m); process.exit(1); };
const version = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8")).version;
const config = JSON.parse(fs.readFileSync(path.join(pkg, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
// The viewer's script and styles are Text modules (wrangler.jsonc rules); other .js files are ES modules.
const typeOf = (name) => /\.client\.js$|\.css$/.test(name) ? "text" : name.endsWith(".js") || name.endsWith(".mjs") ? "esm" : name.endsWith(".wasm") ? "wasm" : name.endsWith(".bin") ? "data" : "text";
const modules = [];
for (const name of fs.readdirSync(dist).sort()) {
  const file = path.join(dist, name);
  if (!fs.statSync(file).isFile()) fail(`unexpected folder ${name}`);
  const body = fs.readFileSync(file);
  const type = typeOf(name);
  // The Worker runs no Node: a node: import in the bundle would fail at upload or at run time.
  if (type === "esm" && /\b(from\s*|import\s*\(\s*|require\s*\(\s*)["']node:/.test(body.toString("utf8"))) fail(`${name} imports node:*`);
  modules.push({ name, type, sha256: crypto.createHash("sha256").update(body).digest("hex") });
}
const manifest = { version, compatibility_date: config.compatibility_date, main_module: "index.js", modules };
if (!modules.some((m) => m.name === "index.js" && m.type === "esm")) fail("index.js is missing");
fs.writeFileSync(path.join(dist, "worker.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`Worker ${version}: ${modules.map((m) => m.name).join(", ")}`);
JS

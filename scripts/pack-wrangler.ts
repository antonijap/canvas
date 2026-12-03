// node scripts/pack-wrangler.ts <out>: the smallest copy of wrangler that runs `wrangler login` and `wrangler whoami`
// with the app's Node, for Connect Cloudflare (src/cloudflare-auth.ts). scripts/release-app.sh puts it at
// Resources/server/cloud/adapters/cloudflare/wrangler.
//
// wrangler is the vetted dev dependency of cloud/adapters/cloudflare; nothing is downloaded. Its bundled cli.js loads a
// few packages at start (esbuild, miniflare, blake3-wasm; miniflare loads undici, ws and workerd). Those are copied
// as JavaScript only: esbuild's and workerd's native programs are left out (signing in never builds or runs a Worker),
// and workerd's loader, which looks for its program when it loads, finds a small script in its place that says so.
// wrangler formats its warnings and errors with esbuild's program; without it wrangler prints the plain message and
// stack instead, which is enough: Canvas reads only the exit code, wrangler's config file and three known phrases.
// The copy is checked: no .node modules and no Mach-O files.

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const out = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: node scripts/pack-wrangler.ts <out>"); process.exit(2); }
const root = path.resolve(import.meta.dirname, "..");
const link = path.join(root, "cloud", "adapters", "cloudflare", "node_modules", "wrangler");
if (!fs.existsSync(path.join(link, "package.json"))) { console.error("wrangler is not installed: pnpm --dir cloud/adapters/cloudflare install --frozen-lockfile"); process.exit(1); }
const wrangler = fs.realpathSync(link);

/** The folder of package `name` as `from` resolves it. */
function pkgDir(name: string, from: string): string {
  const req = createRequire(path.join(from, "package.json"));
  let dir = path.dirname(req.resolve(name));
  while (!fs.existsSync(path.join(dir, "package.json")) || JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name !== name) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error(`cannot find ${name}`);
    dir = up;
  }
  return dir;
}

const SKIP = new Set(["node_modules", ".bin", "bin", "templates"]);
function copy(from: string, to: string, keep: (rel: string) => boolean): void {
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const rel = path.join(to, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name) && keep(e.name)) copy(path.join(from, e.name), rel, keep); continue; }
    if (!e.isFile() || e.name.endsWith(".map") || e.name.endsWith(".d.ts") || e.name.endsWith(".d.mts") || !keep(e.name)) continue;
    fs.mkdirSync(to, { recursive: true });
    fs.copyFileSync(path.join(from, e.name), rel);
  }
}

fs.rmSync(out, { recursive: true, force: true });
const nm = path.join(out, "node_modules");

// wrangler itself: its manifest, licence and the one bundled file it runs.
const w = path.join(nm, "wrangler");
fs.mkdirSync(path.join(w, "wrangler-dist"), { recursive: true });
for (const f of fs.readdirSync(wrangler)) if (/^(package\.json|LICENSE.*|README\.md)$/i.test(f)) fs.copyFileSync(path.join(wrangler, f), path.join(w, f));
fs.copyFileSync(path.join(wrangler, "wrangler-dist", "cli.js"), path.join(w, "wrangler-dist", "cli.js"));

// What cli.js loads at start, and what those load.
const miniflare = pkgDir("miniflare", wrangler);
const deps: [string, string][] = [["esbuild", wrangler], ["miniflare", wrangler], ["blake3-wasm", wrangler], ["undici", miniflare], ["ws", miniflare], ["workerd", miniflare]];
// Not loaded to sign in: miniflare's local explorer pages and workerd's bundled Worker runtime.
const unused = new Set(["local-explorer-ui", "worker.mjs"]);
for (const [name, from] of deps) copy(pkgDir(name, from), path.join(nm, name), (f) => !unused.has(f));

// workerd's loader resolves its program when it loads; signing in never runs it.
for (const p of ["@cloudflare-workerd-darwin-arm64", "@cloudflare-workerd-darwin-64"]) {
  fs.writeFileSync(path.join(nm, "workerd", "lib", `downloaded-${p}-workerd`), "#!/bin/sh\necho \"Canvas ships wrangler for signing in to Cloudflare only; workerd is not included.\" >&2\nexit 1\n", { mode: 0o755 });
}

// Checked: nothing native.
const MACHO = new Set(["cffaedfe", "cefaedfe", "cafebabe", "feedfacf", "feedface"]);
let bytes = 0;
const walk = (d: string): void => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) { walk(f); continue; }
    const head = Buffer.alloc(4);
    const fd = fs.openSync(f, "r");
    fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    if (e.name.endsWith(".node") || MACHO.has(head.toString("hex"))) { console.error(`pack-wrangler: native file in the copy: ${f}`); process.exit(1); }
    bytes += fs.statSync(f).size;
  }
};
walk(out);
console.log(`wrangler for sign-in: ${(bytes / 1e6).toFixed(1)} MB in ${out}`);

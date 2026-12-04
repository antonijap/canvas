// Changes whenever any code under src/ does, so a running server from older code gets replaced.

import { createHash, type Hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL(".", import.meta.url));

/**
 * Which copy of Canvas's code this is (the installed app's, a checkout, a worktree): a short hash of the src folder's
 * path, so a client can tell "older code of my copy" from "another copy's code" without the path itself leaving.
 */
export function codeRootId(root = SRC): string {
  return createHash("sha1").update(path.resolve(root)).digest("hex").slice(0, 12);
}

/** Every file under `root` into `h`, sorted by path, each as its path below `root` (after `prefix`) then its bytes. */
function hashTree(h: Hash, root: string, prefix = ""): void {
  const dir = root.endsWith(path.sep) ? root : root + path.sep;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  const files = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
  for (const f of files) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(f);
    } catch (e) {
      // Gone since the listing (a test's or an editor's temp file): it is not part of the code any more.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    h.update(prefix + f.slice(dir.length)).update(bytes);
  }
}

/** The server's code: every file under src (apps/macos/ShellLogic.swift ServerCode.version hashes it the same way). */
export function version(root = SRC): string {
  const h = createHash("sha1");
  hashTree(h, root);
  return h.digest("hex").slice(0, 12);
}

// Relative imports, dynamic imports and `new URL("./worker.ts", import.meta.url)` files a module loads.
const LOADS = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew\s+URL\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** Every file reachable from `entry` through relative imports (src/page code the MCP never loads is not). */
function loadedFiles(entry: string): string[] {
  const seen = new Set<string>(), stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    seen.add(file);
    if (!/\.(m?[jt]s)$/.test(file)) continue;
    for (const m of text.matchAll(LOADS)) stack.push(path.resolve(path.dirname(file), m[1]));
  }
  return [...seen];
}

/**
 * The code a canvas-mcp process runs: the mcp folder and the src files it imports, so a change to either is a new
 * version, and a change to code the MCP never loads (the page, the server's own routes, a Finder .DS_Store) is not.
 * The MCP sends the one it loaded (x-canvas-mcp-version); the server compares it with the code on disk
 * (src/onboarding.ts). Without mcp/server.ts (a bare test tree) it covers all of src and mcp.
 */
export function mcpCodeVersion(srcRoot = SRC): string {
  const h = createHash("sha1");
  const src = path.resolve(srcRoot), mcp = path.join(src, "..", "mcp"), entry = path.join(mcp, "server.ts");
  if (!fs.existsSync(entry)) {
    hashTree(h, src, "src/");
    hashTree(h, mcp, "mcp/");
    return h.digest("hex").slice(0, 12);
  }
  const inside = (root: string, f: string) => f.startsWith(root + path.sep);
  const files = new Set(loadedFiles(entry).filter(f => inside(src, f)).map(f => "src/" + path.relative(src, f)));
  for (const e of fs.readdirSync(mcp, { recursive: true, withFileTypes: true })) {
    if (e.isFile() && !path.relative(mcp, path.join(e.parentPath, e.name)).split(path.sep).some(part => part.startsWith("."))) {
      files.add("mcp/" + path.relative(mcp, path.join(e.parentPath, e.name)));
    }
  }
  for (const rel of [...files].sort()) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(path.join(src, "..", rel));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    h.update(rel.split(path.sep).join("/")).update(bytes);
  }
  return h.digest("hex").slice(0, 12);
}

// Picks up a Canvas update without a new agent session. When the files this MCP loaded change (an install, a pull),
// it waits until no call is running, checks that the new files load, then replaces itself with them in the same
// process (process.execve): same pid, same stdin and stdout, so the agent keeps its connection. Messages that arrive
// meanwhile wait in the pipe and the new code answers them. stdout is the protocol: nothing here writes to it.

import { spawn } from "node:child_process";
import { mcpCodeVersion } from "../src/version.ts";

/** At most one look at the files per this many ms (hashing them takes a moment). */
const CHECK_EVERY_MS = Number(process.env.CANVAS_MCP_RELOAD_CHECK_MS) || 10_000;

let running = 0;
let lastCheck = 0;
let busy = false;
/** A version whose files did not load: not tried again until the files change once more. */
let broken: string | undefined;
let loaded: string | undefined;
let pending: (() => number) | undefined;
let state: (() => Record<string, string>) | undefined;

export const reloadEnabled = () =>
  process.env.CANVAS_MCP_NO_RELOAD !== "1" && typeof (process as { execve?: unknown }).execve === "function" && !!process.argv[1];

/**
 * Turn it on once the transport is connected. `loadedVersion`: mcpCodeVersion() at start. `unread`: bytes the
 * transport has read but not handled. `env`: what the next process needs to carry on (session id, agent name).
 */
export function watchForUpdates(loadedVersion: string, unread: () => number, env: () => Record<string, string>): void {
  loaded = loadedVersion;
  pending = unread;
  state = env;
}

export function callStarted(): void {
  running++;
}

export function callEnded(): void {
  running = Math.max(0, running - 1);
  if (running === 0) setTimeout(() => void maybeReload(), 50).unref();
}

/** Whether the files on disk differ from what runs here and would load. Never throws. */
async function newVersionLoads(): Promise<boolean> {
  const now = Date.now();
  if (now - lastCheck < CHECK_EVERY_MS) return false;
  lastCheck = now;
  let current: string;
  try {
    current = mcpCodeVersion();
  } catch {
    return false;
  }
  if (current === loaded || current === broken) return false;
  // Load the new files in a child first (CANVAS_MCP_LOAD_CHECK: it exits before it talks): a half-copied update or
  // a syntax error leaves this process as it is.
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]], {
      env: { ...process.env, CANVAS_MCP_LOAD_CHECK: "1" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 30_000);
    child.on("error", () => { clearTimeout(timer); resolve(false); });
    child.on("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
  });
  if (!ok) broken = current;
  return ok;
}

async function maybeReload(): Promise<void> {
  if (busy || running > 0 || !loaded || !reloadEnabled()) return;
  busy = true;
  try {
    if (!(await newVersionLoads()) || running > 0) return;
    // Stop reading, then let anything already read reach its handler.
    process.stdin.pause();
    await new Promise((r) => setImmediate(r));
    if (running > 0 || (pending?.() ?? 0) > 0) {
      process.stdin.resume();
      return;
    }
    // The last answer must be out before the process is replaced.
    await new Promise<void>((r) => process.stdout.write("", () => r()));
    const env = { ...process.env, ...state?.(), CANVAS_MCP_RELOADED: "1" } as Record<string, string>;
    delete env.CANVAS_MCP_LOAD_CHECK;
    process.stderr.write("[canvas-mcp] Canvas was updated: loading the new version\n");
    (process as unknown as { execve: (file: string, args: string[], env: Record<string, string>) => never })
      .execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], env);
  } catch (e) {
    process.stderr.write(`[canvas-mcp] could not load the new version: ${(e as Error).message}\n`);
    process.stdin.resume();
  } finally {
    busy = false;
  }
}

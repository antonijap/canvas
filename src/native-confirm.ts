// Native approval for administrative and publishing actions (v5.1 #1). The Canvas app's shell raises the dialog; this
// file only asks and checks the answer.
//
// Trust comes from a secret, never from a client's declared role: the shell makes 32 random bytes at launch and writes
// them as the first line of this server's stdin (the server is started with CANVAS_SHELL_SECRET_STDIN=1). Every
// share.confirm answer carries it. An answer counts once, for the request id it answers, with the same action and the
// same hash of the displayed parameters. The op is not in the bridge's public list, so MCP cannot send it.
//
// No shell, or a shell that never sent its secret: `needs_app` (an agent without the app cannot approve anything).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { approvalHash, type ApprovalAction, type ApprovalAnswer, type ApprovalParams, type ApprovalRequest } from "../cloud/protocol-share.ts";
import { askShell, BridgeError } from "./bridge.ts";

const SECRET = /^[A-Za-z0-9+/=_-]{32,128}$/;
let secretDigest: Buffer | null = null;

/** Keeps only a digest of the secret, so a memory dump of this process has no value to replay. Null clears it. */
export function setShellSecret(secret: string | null): void {
  secretDigest = secret && SECRET.test(secret) ? createHash("sha256").update(secret).digest() : null;
}

/** Reads the secret from the first line of a stream (stdin) and stops reading. True when a valid secret was set. */
export function readShellSecretFrom(stream: NodeJS.ReadableStream): Promise<boolean> {
  return new Promise((resolve) => {
    let buf = "";
    const done = (ok: boolean) => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onEnd);
      (stream as { pause?: () => void }).pause?.();
      resolve(ok);
    };
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0 && buf.length < 512) return;
      const line = (nl < 0 ? buf : buf.slice(0, nl)).trim();
      setShellSecret(line);
      done(secretDigest !== null);
    };
    const onEnd = () => done(false);
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onEnd);
  });
}

const sameSecret = (given: unknown): boolean => {
  if (!secretDigest || typeof given !== "string" || given.length > 256) return false;
  return timingSafeEqual(createHash("sha256").update(given).digest(), secretDigest);
};

export type Confirm = { ok: true } | { ok: false; code: "needs_app" | "denied"; message: string };

const NEEDS_APP: Confirm = { ok: false, code: "needs_app", message: "This needs the Canvas app: open it and approve there." };
const pending = new Map<string, { action: ApprovalAction; paramsHash: string }>();

/**
 * Asks the person, in the app, to allow `action` with exactly these parameters. The dialog shows the parameters; the
 * answer is bound to their hash. `ask` is the shell channel (tests give their own).
 */
export async function confirmInApp(
  action: ApprovalAction,
  params: ApprovalParams,
  deps: { ask?: (op: string, args: Record<string, unknown>, timeoutMs: number) => Promise<unknown>; timeoutMs?: number } = {},
): Promise<Confirm> {
  if (!secretDigest) return NEEDS_APP;
  const id = randomBytes(16).toString("hex");
  const paramsHash = await approvalHash(action, params);
  const request: ApprovalRequest = { id, action, params, paramsHash };
  pending.set(id, { action, paramsHash });
  let answer: unknown;
  let expected: { action: ApprovalAction; paramsHash: string } | undefined;
  try {
    answer = await (deps.ask ?? askShell)("share.confirm", request as unknown as Record<string, unknown>, deps.timeoutMs ?? 120_000);
  } catch (e) {
    if (e instanceof BridgeError && (e.code === "no_shell" || e.code === "client_gone" || e.code === "background_mode")) return NEEDS_APP;
    return { ok: false, code: "denied", message: "The app did not answer, so nothing was done." };
  } finally {
    // Single use: whatever happens, this id is spent when the answer arrives.
    expected = pending.get(id);
    pending.delete(id);
  }
  const a = (answer && typeof answer === "object" ? answer : {}) as Partial<ApprovalAnswer>;
  if (!expected || a.id !== id || a.action !== expected.action || a.paramsHash !== expected.paramsHash || !sameSecret(a.shellSecret) || typeof a.allow !== "boolean") {
    return { ok: false, code: "denied", message: "The app's answer was not accepted, so nothing was done." };
  }
  return a.allow ? { ok: true } : { ok: false, code: "denied", message: "You chose Deny in the app." };
}

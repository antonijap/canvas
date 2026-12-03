// Native approval (v5.1 #1): the app's shell answers a share.confirm request with the per-launch secret it wrote to
// this server's stdin. An answer counts once, for the same request id, action and parameters hash.

import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { approvalHash } from "../cloud/protocol-share.ts";
import { handleBridge } from "../src/bridge.ts";
import { confirmInApp, readShellSecretFrom, setShellSecret } from "../src/native-confirm.ts";

const SECRET = "s".repeat(8) + "0123456789abcdef".repeat(3) + "AB";
const params = { account: "Studio", file: "6f1c1b6e-2f0a-4b53-9d0e-7c1a2b3c4d5e", title: "Brand", mode: "link" as const, boards: ["Home"], comments: true };

afterEach(() => setShellSecret(null));

type Asked = { op: string; args: any };
const shellSays = (make: (a: Asked) => unknown, seen: Asked[] = []) => async (op: string, args: any) => { seen.push({ op, args }); return make({ op, args }); };
const good = (a: Asked, over: Record<string, unknown> = {}) => ({ id: a.args.id, action: a.args.action, paramsHash: a.args.paramsHash, allow: true, shellSecret: SECRET, ...over });

test("with no shell connected the answer is needs_app and nothing is allowed", async () => {
  setShellSecret(SECRET);
  const r = await confirmInApp("publish", params);
  assert.deepEqual(r, { ok: false, code: "needs_app", message: r.ok ? "" : r.message });
  assert.match(String(!r.ok && r.message), /Canvas app/);
});

test("a shell that never sent its secret cannot approve anything", async () => {
  const seen: Asked[] = [];
  const r = await confirmInApp("publish", params, { ask: shellSays((a) => good(a), seen) });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "needs_app");
  assert.equal(seen.length, 0, "no dialog is raised that could never be accepted");
});

test("Allow with the secret, the same id, action and parameters hash is approved", async () => {
  setShellSecret(SECRET);
  const seen: Asked[] = [];
  const r = await confirmInApp("publish", params, { ask: shellSays((a) => good(a), seen) });
  assert.deepEqual(r, { ok: true });
  assert.equal(seen[0].op, "share.confirm");
  assert.equal(seen[0].args.action, "publish");
  assert.deepEqual(seen[0].args.params, params);
  assert.equal(seen[0].args.paramsHash, await approvalHash("publish", params));
  assert.match(seen[0].args.id, /^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(seen[0].args).includes(SECRET), "the secret is never sent to the shell");
});

test("Deny is denied", async () => {
  setShellSecret(SECRET);
  const r = await confirmInApp("publish", params, { ask: shellSays((a) => good(a, { allow: false })) });
  assert.equal(!r.ok && r.code, "denied");
});

for (const [name, over] of [
  ["a wrong secret", { shellSecret: "x".repeat(SECRET.length) }],
  ["a missing secret", { shellSecret: undefined }],
  ["another request id", { id: "0".repeat(32) }],
  ["another action", { action: "stop-all" }],
  ["another parameters hash", { paramsHash: "0".repeat(64) }],
  ["allow as the text yes", { allow: "yes" }],
] as const) {
  test(`${name} is not an approval`, async () => {
    setShellSecret(SECRET);
    const r = await confirmInApp("publish", params, { ask: shellSays((a) => good(a, over as Record<string, unknown>)) });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.code, "denied");
  });
}

test("an answer to one request cannot approve another: ids are single use", async () => {
  setShellSecret(SECRET);
  let first: any;
  assert.deepEqual(await confirmInApp("publish", params, { ask: shellSays((a) => (first = good(a))) }), { ok: true });
  const r = await confirmInApp("publish", params, { ask: shellSays(() => first) });
  assert.equal(r.ok, false, "the old answer carries the old id");
});

test("a shell that does not answer in time is denied, not approved", async () => {
  setShellSecret(SECRET);
  const { BridgeError } = await import("../src/bridge.ts");
  const r = await confirmInApp("publish", params, { ask: async () => { throw new BridgeError("timeout", "no answer"); } });
  assert.equal(!r.ok && r.code, "denied");
});

test("the secret is the first line of stdin and only that", async () => {
  const input = Readable.from([`${SECRET}\n`, "second line\n"]);
  assert.equal(await readShellSecretFrom(input), true);
  const r = await confirmInApp("publish", params, { ask: shellSays((a) => good(a)) });
  assert.deepEqual(r, { ok: true });
  assert.equal(await readShellSecretFrom(Readable.from(["short\n"])), false, "a short line is not a secret");
});

// ---- through the real bridge ----

async function bridgeServer() {
  const ctx = { snapOf: () => { throw new Error("no doc"); }, nodeAt: () => undefined } as any;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!(await handleBridge(req, res, url, ctx))) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, close: () => { server.closeAllConnections(); server.close(); } };
}

test("MCP cannot send share.confirm through /api/bridge/cmd", async () => {
  const s = await bridgeServer();
  try {
    const r = await fetch(`${s.base}/api/bridge/cmd`, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify({ op: "share.confirm", args: {} }) });
    assert.equal(r.status, 501);
  } finally { s.close(); }
});

test("a shell connected to the bridge is asked and its answer decides", async () => {
  setShellSecret(SECRET);
  const s = await bridgeServer();
  const ac = new AbortController();
  try {
    const sse = await fetch(`${s.base}/api/bridge/events?client=shell-test-1&role=shell`, { signal: ac.signal });
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    const next = async (want: string) => {
      let buf = "";
      for (;;) {
        const { value } = await reader.read();
        buf += dec.decode(value);
        const m = [...buf.matchAll(/data: (.+)\n/g)].map((x) => JSON.parse(x[1])).find((x) => x.type === want);
        if (m) return m;
      }
    };
    await next("hello");
    const run = confirmInApp("publish", params);
    const cmd = await next("cmd");
    assert.equal(cmd.op, "share.confirm");
    const ack = (shellSecret: string) => fetch(`${s.base}/api/ack`, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify({ client: "shell-test-1", id: cmd.id, ok: true, result: { id: cmd.args.id, action: cmd.args.action, paramsHash: cmd.args.paramsHash, allow: true, shellSecret } }) });
    assert.equal((await ack(SECRET)).status, 200);
    assert.deepEqual(await run, { ok: true });
  } finally { ac.abort(); s.close(); }
});

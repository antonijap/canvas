import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  approvalHash, canonicalJson, checkBundleManifest, decodeKeychainValue, encodeKeychainValue, guestLookupKey,
  KEYCHAIN_ITEMS, keychainAccount, publicReceipt, routeAuth, type ApprovalParams,
} from "../cloud/protocol-share.ts";

const share = "AbCdEfGhIjKlMnOpQrStUv";
const install = "6f1c2a4e-3b5d-4c7e-8f90-a1b2c3d4e5f6";
const file = "0b7a1e52-9c34-4d6f-a8e1-2f3c4d5e6f70";

test("canonicalJson sorts keys at every depth, keeps array order and drops undefined", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: undefined, x: 2 }], c: "é" } }), '{"a":{"c":"é","d":[3,{"x":2,"z":1}]},"b":1}');
});

test("approvalHash binds the action and the exact params, not their key order", async () => {
  const params: ApprovalParams = { file, mode: "link", boards: ["b1", "b2"], expiresDays: 7, comments: true };
  const hash = await approvalHash("publish", params);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, createHash("sha256").update("publish\n" + canonicalJson(params)).digest("hex"));
  assert.equal(await approvalHash("publish", { comments: true, expiresDays: 7 as const, boards: ["b1", "b2"], mode: "link" as const, file }), hash);
  assert.notEqual(await approvalHash("publish", { ...params, boards: ["b2", "b1"] }), hash);
  assert.notEqual(await approvalHash("publish", { ...params, mode: "password" as const }), hash);
  assert.notEqual(await approvalHash("update-link", params), hash);
});

test("a Keychain value is base64 of UTF-8 JSON, byte for byte what Node's Buffer writes", () => {
  const value = { token: "ccd_0123456789abcdef." + "A".repeat(43), origin: "https://canvas-cloud-ab12cd.studio.workers.dev", note: "Anna’s Mac" };
  const encoded = encodeKeychainValue(value);
  assert.equal(encoded, Buffer.from(JSON.stringify(value), "utf8").toString("base64"));
  assert.deepEqual(decodeKeychainValue(encoded), value);
  assert.deepEqual(decodeKeychainValue(encoded + "\n"), value);
});

test("decodeKeychainValue refuses what is not base64 JSON", () => {
  assert.equal(decodeKeychainValue("not base64!"), null);
  assert.equal(decodeKeychainValue(Buffer.from("plain text").toString("base64")), null);
  assert.equal(decodeKeychainValue(Buffer.from([0xff, 0xfe, 0x22]).toString("base64")), null);
  assert.equal(decodeKeychainValue(""), null);
});

test("Keychain account names follow the item list and the Node account rule", () => {
  assert.equal(keychainAccount("hosted", install), `hosted:${install}`);
  assert.equal(keychainAccount("cfApi", install), `cf-api:${install}`);
  assert.equal(keychainAccount("cfApiPending", "n0nce-0123456789ab"), "cf-api:pending:n0nce-0123456789ab");
  assert.equal(keychainAccount("sharePw", share), `share-pw:${share}`);
  assert.equal(keychainAccount("sharePwPending", file), `share-pw:pending:${file}`);
  assert.equal(keychainAccount("hosted", "../x"), null);
  assert.equal(keychainAccount("sharePw", "short"), null);
  assert.equal(keychainAccount("cfApiPending", "bad nonce"), null);
  for (const item of Object.values(KEYCHAIN_ITEMS)) assert.match(item.prefix, /^[a-z-]+:(pending:)?$/);
});

test("routeAuth gives each Worker route its auth kind and fails closed for unknown routes", () => {
  assert.deepEqual(routeAuth("GET", "/v1/info")?.auth, "none");
  assert.deepEqual(routeAuth("POST", "/v1/bootstrap")?.auth, "owner-bootstrap");
  assert.deepEqual(routeAuth("POST", "/v1/join")?.auth, "ccj");
  assert.deepEqual(routeAuth("GET", `/s/${share}`)?.auth, "none");
  assert.deepEqual(routeAuth("POST", `/s/${share}/comments`)?.auth, "none");
  assert.deepEqual(routeAuth("GET", `/s/${share}/v/3/b/2.png`)?.auth, "none");
  assert.deepEqual(routeAuth("GET", "/_s/viewer.js")?.auth, "none");
  assert.deepEqual(routeAuth("GET", "/v1/me")?.auth, "ccd-member");
  assert.deepEqual(routeAuth("PUT", `/v1/files/${file}/uploads/u1/parts/3`)?.auth, "ccd-member");
  assert.deepEqual(routeAuth("POST", `/v1/files/${file}/shares`), { method: "POST", path: "/v1/files/:f/shares", auth: "ccd-member", check: "file-owner" });
  assert.deepEqual(routeAuth("DELETE", `/v1/shares/${share}`)?.check, "file-owner");
  assert.deepEqual(routeAuth("POST", "/v1/admin/lock")?.auth, "ccd-owner");
  assert.equal(routeAuth("GET", "/v1/bootstrap"), null);
  assert.equal(routeAuth("DELETE", "/v1/info"), null);
  assert.equal(routeAuth("GET", "/v1/unknown"), null);
  assert.equal(routeAuth("GET", "/s/short"), null);
});

test("every app share and Cloudflare POST route needs x-canvas, and the widening ones a native approval", () => {
  assert.deepEqual(routeAuth("POST", "/api/share/publish"), { method: "POST", path: "/api/share/publish", auth: "app", gate: ["x-canvas", "native-approval"] });
  assert.deepEqual(routeAuth("POST", "/api/share/stop")?.gate, ["x-canvas"]);
  assert.deepEqual(routeAuth("POST", "/api/share/stop-all")?.gate, ["x-canvas", "native-approval"]);
  assert.deepEqual(routeAuth("POST", "/api/cloud/cloudflare/invite")?.gate, ["x-canvas", "native-approval"]);
  assert.deepEqual(routeAuth("POST", "/api/cloud/cloudflare/verify")?.gate, ["x-canvas"]);
  // Starting a sign-in only opens Cloudflare's consent page; the install it leads to stays gated.
  assert.deepEqual(routeAuth("POST", "/api/cloud/cloudflare/connect")?.gate, ["x-canvas"]);
  assert.deepEqual(routeAuth("POST", "/api/cloud/cloudflare/connect/cancel")?.gate, ["x-canvas"]);
  assert.deepEqual(routeAuth("GET", "/api/cloud/cloudflare/people")?.gate, []);
});

test("the guest lookup key is share, live version, board and layer, and refuses malformed parts", () => {
  assert.equal(guestLookupKey({ share, version: 3, n: 2, layer: "l17" }), `${share}|3|2|l17`);
  assert.equal(guestLookupKey({ share, version: 0, n: 2, layer: "l17" }), null);
  assert.equal(guestLookupKey({ share, version: 3, n: -1, layer: "l17" }), null);
  assert.equal(guestLookupKey({ share, version: 3, n: 2, layer: "node-1" }), null);
  assert.equal(guestLookupKey({ share: "x|y", version: 3, n: 2, layer: "l1" }), null);
});

test("publicReceipt keeps only the guest's own pin and drops room ids and sequence", () => {
  const receipt = publicReceipt({ thread: file, comment: install, seq: 41 },
    { nonce: "nonce-0123456789ab", version: 3, n: 2, layer: "l17", fx: 0.5, fy: 0.25 }, "2026-12-04T10:00:00.000Z");
  assert.deepEqual(receipt, { id: install, nonce: "nonce-0123456789ab", version: 3, n: 2, layer: "l17", fx: 0.5, fy: 0.25, at: "2026-12-04T10:00:00.000Z" });
  assert.equal("seq" in receipt || "thread" in receipt, false);
});

test("checkBundleManifest accepts the build's manifest and refuses missing main, bad hashes or node: modules", () => {
  const sha = "a".repeat(64);
  const good = { version: "1.0.0", compatibility_date: "2026-11-01", main_module: "index.js",
    modules: [{ name: "index.js", type: "esm", sha256: sha }, { name: "viewer.client.js", type: "text", sha256: sha }] };
  assert.equal(checkBundleManifest(good), null);
  assert.match(checkBundleManifest({ ...good, main_module: "main.js" }) ?? "", /main/);
  assert.match(checkBundleManifest({ ...good, modules: [{ ...good.modules[0], sha256: "x" }] }) ?? "", /sha256/);
  assert.match(checkBundleManifest({ ...good, modules: [...good.modules, { name: "node:fs", type: "esm", sha256: sha }] }) ?? "", /name/);
  assert.match(checkBundleManifest({ ...good, compatibility_date: "soon" }) ?? "", /compatibility_date/);
  assert.match(checkBundleManifest({ ...good, modules: [...good.modules, good.modules[1]] }) ?? "", /twice/);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isUuid } from "../cloud/protocol.ts";
import {
  CF_LIMITS, cleanCfOrigin, cleanGuestBody, cleanGuestName, formatInviteV2, isGuestNonce, isInstallId, isShareId,
  newShareId, parseInviteV2, PERMISSION_KEYS, SHARE_ROUTES, uuidFromHash,
} from "../cloud/protocol-share.ts";

const host = "6f1c2a4e-3b5d-4c7e-8f90-a1b2c3d4e5f6";
const code = "ccj_0123456789abcdef." + "A".repeat(43);

test("uuidFromHash is a deterministic RFC 4122 version 8 uuid of the SHA-256 of share id and nonce", async () => {
  const shareId = "AbCdEfGhIjKlMnOpQrStUv";
  const id = await uuidFromHash(shareId, "nonce-0123456789ab");
  assert.ok(isUuid(id));
  assert.equal(id[14], "8");
  assert.match(id[19], /[89ab]/);
  assert.equal(await uuidFromHash(shareId, "nonce-0123456789ab"), id);
  const hex = createHash("sha256").update(`canvas-guest\u0000${shareId}\u0000nonce-0123456789ab`).digest("hex").slice(0, 32).split("");
  hex[12] = "8";
  hex[16] = (0x8 | (parseInt(hex[16], 16) & 0x3)).toString(16);
  const want = hex.join("");
  assert.equal(id, `${want.slice(0, 8)}-${want.slice(8, 12)}-${want.slice(12, 16)}-${want.slice(16, 20)}-${want.slice(20)}`);
});

test("uuidFromHash differs when the nonce or the share differs", async () => {
  const a = await uuidFromHash("AbCdEfGhIjKlMnOpQrStUv", "nonce-0123456789ab");
  assert.notEqual(await uuidFromHash("AbCdEfGhIjKlMnOpQrStUv", "nonce-0123456789ac"), a);
  assert.notEqual(await uuidFromHash("AbCdEfGhIjKlMnOpQrStUw", "nonce-0123456789ab"), a);
});

test("a share id is 22 base64url characters, 128 random bits", () => {
  const id = newShareId();
  assert.ok(isShareId(id));
  assert.equal(id.length, 22);
  assert.notEqual(newShareId(), id);
  assert.equal(isShareId("AbCdEfGhIjKlMnOpQrStU"), false);
  assert.equal(isShareId("AbCdEfGhIjKlMnOpQrSt+/"), false);
  assert.equal(isShareId("../../etc/passwdxxxxxxx"), false);
  assert.equal(isShareId(42), false);
});

test("an install id is a lower case uuid", () => {
  assert.ok(isInstallId(host));
  assert.equal(isInstallId(host.toUpperCase()), false);
  assert.equal(isInstallId("not-a-uuid"), false);
});

test("a guest nonce is 16 to 64 base64url characters", () => {
  assert.ok(isGuestNonce("a".repeat(16)));
  assert.ok(isGuestNonce("a".repeat(64)));
  assert.equal(isGuestNonce("a".repeat(15)), false);
  assert.equal(isGuestNonce("a".repeat(65)), false);
  assert.equal(isGuestNonce("a b".repeat(8)), false);
});

test("cleanCfOrigin keeps only a bare https workers.dev origin", () => {
  assert.equal(cleanCfOrigin("https://canvas-cloud-ab12cd.studio.workers.dev"), "https://canvas-cloud-ab12cd.studio.workers.dev");
  assert.equal(cleanCfOrigin("https://canvas-cloud-ab12cd.studio.workers.dev/"), "https://canvas-cloud-ab12cd.studio.workers.dev");
  for (const bad of [
    "http://canvas-cloud-ab12cd.studio.workers.dev",
    "https://canvas-cloud-ab12cd.studio.workers.dev:8443",
    "https://canvas-cloud-ab12cd.studio.workers.dev/v1",
    "https://canvas-cloud-ab12cd.studio.workers.dev?x=1",
    "https://canvas-cloud-ab12cd.studio.workers.dev#x",
    "https://user@canvas-cloud-ab12cd.studio.workers.dev",
    "https://Canvas.studio.workers.dev",
    "https://studio.workers.dev",
    "https://a.b.studio.workers.dev",
    "https://canvas.studio.workers.dev.example.com",
    "https://example.com",
    " https://canvas.studio.workers.dev",
    42,
  ]) assert.equal(cleanCfOrigin(bad), null, String(bad));
});

test("an invite v2 round-trips through format and parse", () => {
  const invite = { name: "Studio", hostId: host, origin: "https://canvas-cloud-ab12cd.studio.workers.dev", code };
  const link = formatInviteV2(invite);
  assert.match(link, /^canvas:\/\/cloud\/join\?v=2&/);
  assert.deepEqual(parseInviteV2(link), invite);
});

test("parseInviteV2 refuses a foreign origin, a bad code, a bad host or version 1", () => {
  const good = new URL(formatInviteV2({ name: "Studio", hostId: host, origin: "https://canvas-cloud-ab12cd.studio.workers.dev", code }));
  const variant = (key: string, value: string) => { const u = new URL(good); u.searchParams.set(key, value); return u.toString(); };
  assert.equal(parseInviteV2(variant("o", "https://example.com")), null);
  assert.equal(parseInviteV2(variant("code", "ccd_0123456789abcdef." + "A".repeat(43))), null);
  assert.equal(parseInviteV2(variant("host", "nope")), null);
  assert.equal(parseInviteV2(variant("v", "1")), null);
  assert.equal(parseInviteV2("https://cloud/join?v=2"), null);
});

test("parseInviteV2 cleans the name and falls back to Cloud", () => {
  const u = new URL(formatInviteV2({ name: "x", hostId: host, origin: "https://canvas-cloud-ab12cd.studio.workers.dev", code }));
  u.searchParams.set("name", "  Studio\u0007  Team ");
  assert.equal(parseInviteV2(u.toString())?.name, "Studio Team");
  u.searchParams.set("name", "");
  assert.equal(parseInviteV2(u.toString())?.name, "Cloud");
});

test("CF_LIMITS gives Paid more file, storage and public room than Free and the same guest bounds", () => {
  const MB = 1024 * 1024;
  assert.equal(CF_LIMITS.free.assetBytes, 25 * MB);
  assert.equal(CF_LIMITS.free.fileBytes, 250 * MB);
  assert.equal(CF_LIMITS.paid.fileBytes, 500 * MB);
  assert.equal(CF_LIMITS.free.storageBytes, 2 * 1024 * MB);
  assert.equal(CF_LIMITS.paid.storageBytes, 4 * 1024 * MB);
  assert.equal(CF_LIMITS.free.publicPerDay, 40_000);
  assert.equal(CF_LIMITS.paid.publicPerDay, 100_000);
  assert.equal(CF_LIMITS.paid.cpuMs, 50);
  assert.equal(CF_LIMITS.free.cpuMs, undefined);
  assert.equal(CF_LIMITS.free.guestName, 60);
  assert.equal(CF_LIMITS.paid.guestBody, 2000);
  assert.equal(CF_LIMITS.free.rate.comment, 6);
});

test("PERMISSION_KEYS asks for Workers edit and makes Turnstile and Billing optional", () => {
  assert.deepEqual(PERMISSION_KEYS.filter(k => !k.optional).map(k => [k.key, k.type]), [["workers_scripts", "edit"]]);
  assert.deepEqual(PERMISSION_KEYS.filter(k => k.optional).map(k => k.key).sort(), ["billing", "turnstile_sites"]);
});

test("SHARE_ROUTES names the public guest routes under /s/", () => {
  assert.equal(SHARE_ROUTES.public.comments.path, "/s/:id/comments");
  assert.equal(SHARE_ROUTES.public.comments.method, "POST");
  assert.equal(SHARE_ROUTES.owner.commit.path, "/v1/shares/:s/versions/:v/commit");
});

test("cleanGuestName trims, strips control characters and caps at 60", () => {
  assert.equal(cleanGuestName("  Ben\u0000 \u001b[31m  Guest \n"), "Ben [31m Guest");
  assert.equal(cleanGuestName("a".repeat(60)), "a".repeat(60));
  assert.equal(cleanGuestName("a".repeat(61)), null);
  assert.equal(cleanGuestName(" \u0007 "), null);
  assert.equal(cleanGuestName(7), null);
});

test("cleanGuestBody keeps line breaks, strips other control characters and caps at 2000", () => {
  assert.equal(cleanGuestBody("  Looks good\r\nShip it\u0000‮  "), "Looks good\nShip it");
  assert.equal(cleanGuestBody("b".repeat(2000)), "b".repeat(2000));
  assert.equal(cleanGuestBody("b".repeat(2001)), null);
  assert.equal(cleanGuestBody("\n\t\n"), null);
  assert.equal(cleanGuestBody(null), null);
});

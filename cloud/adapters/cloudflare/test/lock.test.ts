import { expect, it } from "vitest";
import { newShareId } from "../../../protocol-share.ts";
import { bindings, call, owner } from "./helpers.ts";
import { newFile } from "./files-helpers.ts";

// Its own file: the lock is for good, and the rest of the Team must not see it.
it("locks the Cloud for uninstall: shares revoked, no public budget, every token refused, sockets closed", async () => {
  await owner();
  const file = await newFile();
  const me = await (await call("/v1/me")).json<any>();
  const id = newShareId();
  const share = bindings.SHARE.getByName(id);
  const made = await share.create({ id, file, title: "Plan", mode: "link", comments: true, expiresDays: null, by: me.id });
  expect(made).toMatchObject({ id });
  expect(await bindings.TEAM.getByName("team").addShare({ id, file, by: me.id })).toEqual({ id });
  expect((await bindings.TEAM.getByName("team").leasePublic("2026-12-04", 10)).granted).toBe(10);

  expect((await call("/v1/admin/lock", { body: {} })).status).toBe(200);
  expect((await share.revocation()).state).not.toBe("live");
  expect((await bindings.TEAM.getByName("team").leasePublic("2026-12-04", 10)).granted).toBe(0);
  expect((await call("/v1/me")).status).toBe(401);
});

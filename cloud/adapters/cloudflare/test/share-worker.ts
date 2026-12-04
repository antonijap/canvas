// Test entry for the share package (test/share.vitest.config.ts): the real Share DO, with small Team and Room fakes
// bound as TEAM and ROOM, so the share tests run over real RPC apart from the Worker core.
// A fake can be told to fail its next call: "throw" fails before doing anything, "lost" does the work and then throws,
// like an answer lost on the way back.
import { DurableObject } from "cloudflare:workers";
import type { GuestMoveInput, GuestPin, GuestThreadInput } from "../../../protocol-share.ts";
import type { PortError, ShareMirror } from "../src/ports.ts";
export { Share } from "../src/share/index.ts";

type Fail = "throw" | "lost";

class Faulty extends DurableObject {
  protected async fault(method: string): Promise<Fail | undefined> {
    await this.ctx.storage.put(`calls:${method}`, await this.count(method) + 1);
    const mode = await this.ctx.storage.get<Fail>(`fail:${method}`);
    if (mode) await this.ctx.storage.delete(`fail:${method}`);
    if (mode === "throw") throw new Error(`${method} failed`);
    return mode;
  }
  protected lost(mode: Fail | undefined, method: string) { if (mode === "lost") throw new Error(`${method} answer lost`); }
  async failNext(method: string, mode: Fail) { await this.ctx.storage.put(`fail:${method}`, mode); }
  async count(method: string) { return (await this.ctx.storage.get<number>(`calls:${method}`)) ?? 0; }
}

export class FakeTeam extends Faulty {
  async setFile(file: string, owner: string, creator = owner) { await this.ctx.storage.put(`file:${file}`, { owner, creator }); }
  async fileOwner(file: string) { return (await this.ctx.storage.get<{ owner: string; creator: string }>(`file:${file}`)) ?? null; }
  async setLiveShares(n: number) { await this.ctx.storage.put("liveShares", n); }
  async addShare(share: { id: string; file: string; by: string }) {
    const shares = await this.ctx.storage.list({ prefix: "share:" });
    if (shares.size >= ((await this.ctx.storage.get<number>("liveShares")) ?? 50))
      return { error: "quota", message: "Too many live shares", status: 409 } satisfies PortError;
    await this.ctx.storage.put(`share:${share.id}`, share);
    return { id: share.id };
  }
  async removeShare(id: string) {
    const mode = await this.fault("removeShare");
    await this.ctx.storage.delete(`share:${id}`);
    for (const key of (await this.ctx.storage.list({ prefix: `bytes:${id}|` })).keys()) await this.ctx.storage.delete(key);
    this.lost(mode, "removeShare");
  }
  async hasShare(id: string) { return !!await this.ctx.storage.get(`share:${id}`); }
  async allShares() {
    return [...(await this.ctx.storage.list<{ id: string; file: string }>({ prefix: "share:" })).values()].map(s => ({ id: s.id, file: s.file }));
  }
  async sharesFor(file: string) {
    return [...(await this.ctx.storage.list<{ id: string; file: string }>({ prefix: "share:" })).values()].filter(s => s.file === file).map(s => s.id);
  }
  async setShareBytes(n: number) { await this.ctx.storage.put("allSharesBytes", n); }
  async reserveShareBytes(id: string, version: number, bytes: number) {
    const mode = await this.fault("reserveShareBytes");
    const key = `bytes:${id}|${version}`;
    if (bytes === 0) { await this.ctx.storage.delete(key); this.lost(mode, "reserveShareBytes"); return { reserved: 0 }; }
    let total = 0;
    for (const [k, v] of await this.ctx.storage.list<number>({ prefix: "bytes:" })) if (k !== key) total += v;
    if (total + bytes > ((await this.ctx.storage.get<number>("allSharesBytes")) ?? 500 * 1024 * 1024))
      return { error: "quota", message: "Share storage is full", status: 413 } satisfies PortError;
    await this.ctx.storage.put(key, bytes);
    this.lost(mode, "reserveShareBytes");
    return { reserved: bytes };
  }
  async reserved() { return Object.fromEntries(await this.ctx.storage.list<number>({ prefix: "bytes:" })); }
  /** The day's public budget left; unlimited until set. */
  async setPublicLeft(n: number) { await this.ctx.storage.put("publicLeft", n); }
  async leasePublic(day: string, want: number) {
    await this.fault("leasePublic");
    const left = await this.ctx.storage.get<number>("publicLeft");
    const granted = left === undefined ? want : Math.min(left, want);
    if (left !== undefined) await this.ctx.storage.put("publicLeft", left - granted);
    return { granted, day };
  }
  async locked() { return false; }
}

export interface FakeThread { shareId: string; nonce: string; name: string; body: string; anchor: GuestThreadInput["anchor"]; by: { name: string; guest: true } }

export class FakeRoom extends Faulty {
  async setShare(mirror: ShareMirror) { await this.ctx.storage.put(`mirror:${mirror.id}`, mirror); }
  async mirror(id: string) { return (await this.ctx.storage.get<ShareMirror>(`mirror:${id}`)) ?? null; }
  async disableShare(id: string, gen: number) {
    const mode = await this.fault("disableShare");
    const old = await this.mirror(id);
    await this.ctx.storage.put(`mirror:${id}`, { id, gen: Math.max(gen, old?.gen ?? 0), active: false, comments: old?.comments ?? false });
    this.lost(mode, "disableShare");
  }
  async guestComment(gen: number, input: GuestThreadInput) {
    const mode = await this.fault("guestComment");
    const mirror = await this.mirror(input.shareId);
    if (!mirror || !mirror.active || !mirror.comments || mirror.gen !== gen)
      return { error: "gone", message: "Share is not live", status: 404 } satisfies PortError;
    const prior = await this.ctx.storage.get<{ thread: string; comment: string; seq: number }>(`nonce:${input.nonce}`);
    if (prior) return { receipt: prior, entries: [] };
    const seq = ((await this.ctx.storage.get<number>("seq")) ?? 0) + 1;
    const receipt = { thread: crypto.randomUUID(), comment: crypto.randomUUID(), seq };
    await this.ctx.storage.put("seq", seq);
    await this.ctx.storage.put(`nonce:${input.nonce}`, receipt);
    await this.ctx.storage.put(`thread:${String(seq).padStart(6, "0")}`, { ...input, by: { name: input.name, guest: true } } satisfies FakeThread);
    this.lost(mode, "guestComment");
    return { receipt, entries: [] };
  }
  async threads() { return [...(await this.ctx.storage.list<FakeThread>({ prefix: "thread:" })).values()]; }
  private async threadKey(shareId: string, nonce: string) {
    for (const [k, t] of await this.ctx.storage.list<FakeThread>({ prefix: "thread:" })) if (t.shareId === shareId && t.nonce === nonce) return k;
    return null;
  }
  async guestMove(gen: number, input: GuestMoveInput) {
    const mirror = await this.mirror(input.shareId);
    if (!mirror || !mirror.active || !mirror.comments || mirror.gen !== gen) return { error: "gone", message: "Share is not live", status: 404 } satisfies PortError;
    const key = await this.threadKey(input.shareId, input.nonce);
    if (!key) return { error: "not_found", message: "No such thread", status: 404 } satisfies PortError;
    const t = (await this.ctx.storage.get<FakeThread>(key))!;
    await this.ctx.storage.put(key, { ...t, anchor: input.anchor });
    return { entries: [] };
  }
  async guestPins(gen: number, shareId: string, nonces: string[]) {
    const mirror = await this.mirror(shareId);
    if (!mirror || !mirror.active || mirror.gen !== gen) return { error: "gone", message: "Share is not live", status: 404 } satisfies PortError;
    const out: GuestPin[] = [];
    for (const nonce of nonces) {
      const key = await this.threadKey(shareId, nonce);
      const t = key ? await this.ctx.storage.get<FakeThread>(key) : undefined;
      out.push(t ? { nonce, anchor: t.anchor, resolved: false } : { nonce, gone: true });
    }
    return out;
  }
  /** A member moved the guest's thread in the app. */
  async moveByMember(shareId: string, nonce: string, anchor: GuestThreadInput["anchor"]) {
    const key = await this.threadKey(shareId, nonce);
    if (key) await this.ctx.storage.put(key, { ...(await this.ctx.storage.get<FakeThread>(key))!, anchor });
  }
}

export default { fetch: () => new Response("Not found", { status: 404 }) };

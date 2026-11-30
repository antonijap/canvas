// The protocol 2 page apply from main. Keep its page operations frozen for mixed-version tests.
import { ApplyError, type PageRow, type TreeAccess } from "../../cloud/core/files/apply.ts";
import { type Json, PROTO_KEYS } from "../../cloud/core/schema.ts";
import { META_KEYS, type AppliedOp, type FileOp, type RejectCode, type Val } from "../../cloud/protocol-files.ts";
import type { ApplyFn } from "../../cloud/core/files/seam.ts";


const isObj = (v: unknown): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
const isVal = (v: unknown): v is Val => v === null || (isObj(v) && Object.keys(v).length === 1 && Object.hasOwn(v, "v") && v.v !== undefined);

class Pages {
  private tree: TreeAccess;
  private id: string;
  constructor(tree: TreeAccess, id: string) {
    this.tree = tree;
    this.id = id;
  }
  private fail(code: RejectCode, message: string): never { throw new ApplyError(code, message); }
  private checkIf(target: string, expected: string | 0 | undefined) {
    if (expected !== undefined && this.tree.ver(target) !== expected) this.fail("conflict", "writer changed");
  }
  private indexAfter(list: readonly string[], after: unknown, what: string): number {
    if (after === null) return 0;
    if (typeof after !== "string") this.fail("invalid", `${what}: after must be an id or null`);
    const i = list.indexOf(after);
    if (i < 0) this.fail("conflict", `${what}: "${after}" is not there any more`);
    return i + 1;
  }
  op(op: FileOp): AppliedOp {
    switch (op.k) {
      case "page": return this.page(op);
      case "pageOf": return this.pageOf(op);
      case "meta": return this.metaOp(op);
      default: return this.fail("invalid", "unknown op");
    }
  }

  private pagesNow(): PageRow[] {
    return (this.tree.pages() ?? []).map((p) => ({ id: p.id, name: p.name, boards: [...p.boards] }));
  }

  private page(op: Extract<FileOp, { k: "page" }>): AppliedOp {
    if (typeof op.id !== "string" || !op.id || op.id.length > 200 || PROTO_KEYS.has(op.id)) this.fail("invalid", "page: id must be a non-empty string");
    this.checkIf(`p:${op.id}`, op.if);
    const list = this.pagesNow();
    const at = list.findIndex((p) => p.id === op.id);
    if (op.value === null) {
      if (op.after !== undefined) this.fail("invalid", "page: a removal has no place");
      if (at < 0) return op;
      if (list.length === 1) this.fail("invalid", "page: a file keeps at least one page");
      list.splice(at, 1);
    } else {
      const v = op.value;
      if (!isObj(v) || !isObj(v.v) || Object.keys(v).length !== 1 || typeof v.v.name !== "string" || !v.v.name || v.v.name.length > 200 || Object.keys(v.v).length !== 1) this.fail("invalid", "page: value must be {v: {name}}");
      const row = at >= 0 ? list.splice(at, 1)[0] : { id: op.id, name: "", boards: [] as string[] };
      row.name = v.v.name as string;
      const index = op.after === undefined ? (at >= 0 ? at : list.length) : this.indexAfter(list.map((p) => p.id), op.after, "page");
      list.splice(index, 0, row);
    }
    this.tree.writePages(list);
    this.tree.setVer(`p:${op.id}`, this.id);
    return op;
  }

  private pageOf(op: Extract<FileOp, { k: "pageOf" }>): AppliedOp {
    if (typeof op.board !== "string" || !op.board) this.fail("invalid", "pageOf: board must be an id");
    this.checkIf(`po:${op.board}`, op.if);
    const list = this.pagesNow();
    for (const p of list) {
      const i = p.boards.indexOf(op.board);
      if (i >= 0) (p.boards as string[]).splice(i, 1);
    }
    if (op.page !== null) {
      if (op.after === op.board) this.fail("invalid", "pageOf: a board cannot go after itself");
      const p = list.find((x) => x.id === op.page);
      if (!p) this.fail("conflict", `pageOf: page "${op.page}" is gone`);
      const index = op.after === undefined ? p.boards.length : this.indexAfter(p.boards, op.after, "pageOf");
      (p.boards as string[]).splice(index, 0, op.board);
    } else if (op.after !== undefined) this.fail("invalid", "pageOf: a board on no page has no place");
    if (!this.tree.pages() && op.page === null) return op;
    this.tree.writePages(list);
    this.tree.setVer(`po:${op.board}`, this.id);
    return op;
  }

  private metaOp(op: Extract<FileOp, { k: "meta" }>): AppliedOp {
    if (!META_KEYS.includes(op.key)) this.fail(PROTO_KEYS.has(String(op.key)) ? "forbidden" : "invalid", `meta: "${op.key}" is not a key a file keeps beside its cards`);
    if (!isVal(op.value)) this.fail("invalid", "meta: value must be {v: value} or null");
    this.checkIf(`m:${op.key}`, op.if);
    this.tree.writeMeta(op.key, op.value === null ? undefined : clone(op.value.v));
    this.tree.setVer(`m:${op.key}`, this.id);
    return op;
  }
}

export const applyProtocol2Pages: ApplyFn = (tree, action, ctx = {}) => {
  tree.begin();
  try {
    const run = new Pages(tree, action.id);
    const ops = action.ops.map(op => run.op(op));
    const first = ctx.seq ?? 1;
    tree.commit();
    return { id: action.id, by: ctx.by ?? { id: "anna" }, at: action.at ?? new Date(0).toISOString(),
      first, last: first + ops.length - 1, ops };
  } catch (error) {
    tree.rollback();
    if (!(error instanceof ApplyError)) throw error;
    return { reject: error.code, message: error.message };
  }
};

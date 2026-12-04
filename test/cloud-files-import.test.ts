// Moving a file into a Cloud: a stroke position the Cloud's schema does not know (older files say "inside") goes in
// as "inner", which is how the engine draws it, instead of the Cloud refusing the whole file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { importNodes } from "../src/cloud-files-import.ts";
import { validateNode } from "../cloud/core/schema.ts";

test("an unknown stroke position imports as inner, on layers and in overrides", () => {
  const ops = importNodes([
    { id: "a", type: "frame", stroke: "#000000", strokeWidth: 1, strokeAlignment: "inside", children: [
      { id: "b", type: "rectangle", stroke: "#000000", strokeWidth: 1, strokeAlignment: "outer" },
      { id: "c", type: "ref", ref: "a", descendants: { b: { strokeAlignment: "inside" } } },
    ] },
  ] as any);
  const nodes = ops.map((o: any) => o.node);
  assert.equal(nodes[0].strokeAlignment, "inner");
  assert.equal(nodes[1].strokeAlignment, "outer");
  assert.equal(nodes[2].descendants.b.strokeAlignment, "inner");
  for (const n of nodes) assert.deepEqual(validateNode({ ...n, children: undefined }).filter((e) => e.includes("strokeAlignment")), []);
});

// Some local files hold the same layer id twice (a pasted copy kept its ids). The Cloud needs unique ids: the first
// keeps its id, each later copy and its children get a fresh one, and nothing else changes.
test("a repeated layer id gets a fresh id instead of refusing the file", () => {
  const ops = importNodes([
    { id: "p", type: "frame", children: [
      { id: "x", type: "frame", children: [{ id: "t", type: "text", content: "one" }] },
      { id: "x", type: "frame", children: [{ id: "t", type: "text", content: "two" }] },
    ] },
  ] as any);
  const ids = ops.map((o: any) => o.node.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids.slice(0, 3), ["p", "x", "t"]);
  const second = ops.find((o: any) => o.node.content === "two") as any;
  const secondFrame = ops.find((o: any) => o.node.id === second.parent) as any;
  assert.ok(secondFrame && secondFrame.node.id !== "x" && secondFrame.parent === "p");
  assert.equal((ops.find((o: any) => o.node.content === "one") as any).parent, "x");
});

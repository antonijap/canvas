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


// The move hands the Cloud and its own check the same converted document, so the check after the upload passes.
test("a file with an older stroke position moves and verifies", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path"), crypto = await import("node:crypto");
  const { prepareMove } = await import("../src/cloud-files-move.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-move-stroke-")), old = process.env.HOME;
  process.env.HOME = dir;
  try {
    const source = path.join(dir, "Design.canvas"), dest = path.join(dir, "Cloud.canvas");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "document.json"), JSON.stringify({ version: "2.6", children: [
      { id: "b", type: "frame", stroke: "#000000", strokeWidth: 2, strokeAlignment: "inside", children: [] }] }));
    const out = await prepareMove(source, async (name: string, doc: any, envelope: any) => {
      // The Cloud keeps what the import sends.
      const stored = { ...doc, children: importNodes(doc.children).map((o: any) => o.node) };
      fs.mkdirSync(dest);
      fs.writeFileSync(path.join(dest, "document.json"), JSON.stringify(stored));
      fs.writeFileSync(path.join(dest, "widgets.json"), JSON.stringify(envelope));
      return { id: crypto.randomUUID(), file: dest, name, cloud: "mac://studio", role: "editor" };
    });
    assert.equal(out.verified, true);
    assert.match(fs.readFileSync(path.join(dest, "document.json"), "utf8"), /"strokeAlignment":"inner"/);
  } finally {
    if (old === undefined) delete process.env.HOME; else process.env.HOME = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";

test("browser and Finder image drops retain (40, 40) inside the original frame after switching pages", async (t) => {
  const commands: ((command: unknown) => void)[] = [];
  const element = () => ({ style: {}, appendChild() {}, addEventListener() {} });
  const selections: string[][] = [];
  let writing: Promise<unknown> | undefined;
  const host = {
    view: element(), file: "Studio.canvas", page: "first", cam: { x: 0, y: 0, z: 1 },
    engineView: { infoOf: () => ({ type: "frame" }) },
    pick: () => "frame", chainOf: () => ["frame"],
    worldRectOf: () => host.page === "first" ? { x: 1000, y: 1000, w: 200, h: 200 } : null,
    api: (route: string) => route + "?file=Studio.canvas",
    on(event: string, handler: (command: unknown) => void) {
      if (event === "cmd") commands.push(handler);
    },
    trackWrite(promise: Promise<unknown>) { writing = promise; return promise; },
    setSelection(ids: string[]) { selections.push(ids); },
  };
  const globals = globalThis as Record<string, unknown>;
  const values = { window: { canvasHost: host }, document: { createElement: element, body: element() }, addEventListener() {} };
  for (const [key, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globals, key);
    Object.defineProperty(globals, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globals, key, previous) : delete globals[key]);
  }

  const writes: { page: string; place: { parent: string }; nodes: { x: number; y: number }[] }[] = [];
  let finishUpload: (response: Response) => void;
  let upload: Promise<Response>;
  function delayUpload() { upload = new Promise((resolve) => { finishUpload = resolve; }); }
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("/api/images?")) return upload;
    assert.equal(url, "/api/structure");
    writes.push(JSON.parse(String(init.body)));
    return Response.json({ select: ["image"] });
  });

  const module = "../src/page/drops.js";
  await import(module);
  const file = new File(["image"], "Photo.png", { type: "image/png" });
  const { drops } = host as typeof host & { drops: {
    captureImageDrop(x: number, y: number, cmd: boolean): unknown;
    dropFiles(files: File[], x: number, y: number, cmd: boolean): Promise<void>;
  } };
  delayUpload();
  const dropping = drops.dropFiles([file], 1050, 1050, false);
  host.page = "second";
  const uploaded = () => Response.json({ width: 20, height: 20, url: "media/photo.png" });
  finishUpload!(uploaded());
  await dropping;

  host.page = "first";
  const drop = drops.captureImageDrop(1050, 1050, false);
  host.page = "second";
  delayUpload();
  writing = undefined;
  const command = { cmd: "dropImages", drop, files: [{ name: file.name, type: file.type, data: "aW1hZ2U=" }] };
  for (const handle of commands) handle(command);
  assert.ok(writing);
  finishUpload!(uploaded());
  await writing;

  host.file = "Another.canvas";
  const requests = fetch.mock.callCount();
  for (const handle of commands) handle(command);
  assert.equal(fetch.mock.callCount(), requests, "a different document cannot accept the Finder drop");
  assert.equal(writes.length, 2);
  assert.deepEqual(selections, [], "the other page does not select the dropped image");
  for (const body of writes) {
    assert.equal(body.page, "first");
    assert.equal(body.place.parent, "frame");
    assert.deepEqual([body.nodes[0].x, body.nodes[0].y], [40, 40]);
  }
});

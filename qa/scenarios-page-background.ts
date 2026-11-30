import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { newSecret } from "../cloud/adapters/mac/host.ts";
import { FILE_PROTOCOL_HEADER, FILES_PROTOCOL, LEGACY_FILES_PROTOCOL, LEGACY_PAGE_BACKGROUND_PEER } from "../cloud/protocol-files.ts";
import { decodePng } from "../fidelity/png.ts";
import { sc, T } from "./harness.ts";
import { openTab } from "./lib.ts";

sc("page background", "page colour follows switching, reset, themes and undo", { covers: ["page-background:set", "page-background:reset", "page-background:themes", "page-background:undo", "pages:other-page"], skip: { visual: "Native QA samples canvas pixels in both themes; this scenario checks page state and persistence without a binary baseline." } }, async (t: T) => {
  await t.showPage("layout");
  await t.a.patch("/api/pages/layout", { background: "#2468AC" });
  const bg = "getComputedStyle(document.getElementById('view')).backgroundColor";
  await t.waitFor(`${bg} === 'rgb(36, 104, 172)'`, "custom canvas colour");
  await t.page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  t.eq(await t.ev(bg), "rgb(36, 104, 172)", "custom colour in dark theme");
  await t.showPage("style");
  await t.waitFor(`${bg} === 'rgb(24, 24, 27)'`, "other page uses dark default");
  await t.showPage("layout");
  t.eq(await t.ev(bg), "rgb(36, 104, 172)", "colour returns with page");
  await t.a.patch("/api/pages/layout", { background: null });
  await t.waitFor(`${bg} === 'rgb(24, 24, 27)'`, "reset uses dark default");
  await t.undo();
  await t.waitFor(`${bg} === 'rgb(36, 104, 172)'`, "undo restores colour");
  await t.page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  t.eq(await t.ev(bg), "rgb(36, 104, 172)", "custom colour in light theme");
});

sc("cloud page background", "legacy peers block colours and shared colours render and undo", {
  covers: ["page-background:cloud"],
  hostedCloud: true,
  renderer: "dom",
  skip: { visual: "This scenario samples the shared canvas and saves its own screenshot." },
}, async (t: T) => {
  const host = await t.a.post("/api/cloud/host/start", { name: "Studio", label: "Anna" });
  let tab: Awaited<ReturnType<typeof openTab>> | undefined;
  let legacy: WebSocket | undefined;
  let file: string | undefined;
  try {
    const shared = await t.a.post("/api/cloud/files/create", { cloud: host.url, name: "Shared design" });
    file = shared.file;
    tab = await openTab(t.chromePort);
    const canvas = new T(tab.page, shared.file, t.srv, t.renderer);
    await canvas.a.post("/api/structure", { file, op: "add", nodes: [{
      id: "Board", type: "frame", name: "Shared board", width: 360, height: 220, fill: "#FFFFFF", children: [],
    }] });
    const made = await canvas.a.post("/api/pages", { name: "Second" });
    const [first, second] = made.pages.map((p: { id: string }) => p.id);
    await canvas.open();
    try {
      await canvas.waitFor("window.canvasCloudFile?.pageBackgroundIssue === null", "the colour control enabled");
    } catch (e) {
      const state = await canvas.ev("({status: window.canvasCloudFile?.status, issue: window.canvasCloudFile?.pageBackgroundIssue})");
      throw new Error(`${(e as Error).message}. File state: ${JSON.stringify(state)}`);
    }

    const invited = await t.a.post("/api/cloud/host/invite", { hostId: host.hostId, label: "Ben", role: "editor" });
    const endpoint = "127.0.0.1:" + host.port;
    const token = newSecret("ccd");
    const joined = await fetch(`http://${endpoint}/v1/join`, {
      method: "POST",
      headers: { authorization: `Bearer ${new URL(invited.link).searchParams.get("code")}`, "content-type": "application/json" },
      body: JSON.stringify({ token, device: "Test Mac" }),
    });
    t.eq(joined.status, 200, "peer joined");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const route = `/v1/files/${shared.id}`;
    legacy = new WebSocket(`ws://${endpoint}${route}/socket`, { headers } as unknown as string[]);
    legacy.addEventListener("open", () => legacy?.send(JSON.stringify({
      type: "hello", protocol: LEGACY_FILES_PROTOCOL, file: shared.id, epoch: 1, since: 0, pending: [],
    })));
    const blocked = `window.canvasCloudFile?.pageBackgroundIssue === ${JSON.stringify(LEGACY_PAGE_BACKGROUND_PEER)}`;
    await canvas.waitFor(blocked, "the older peer disables the colour control");
    try {
      await canvas.a.patch(`/api/pages/${first}`, { name: "Must wait", background: "#2468AC" });
      t.ok(false, "editing while a legacy peer is connected must fail");
    } catch (e) {
      t.eq((e as Error & { status?: number }).status, 409, "the page edit is refused");
    }
    legacy.close();
    await canvas.waitFor("window.canvasCloudFile?.pageBackgroundIssue === null", "the colour control enabled after the older peer leaves");
    await canvas.a.patch(`/api/pages/${first}`, { name: "Shared colour", background: "#2468AC" });
    const background = "getComputedStyle(document.getElementById('view')).backgroundColor";
    await canvas.waitFor(`${background} === 'rgb(36, 104, 172)'`, "the local colour drawn");
    await canvas.waitFor("window.canvasCloudFile?.pending === 0", "the host confirmed the colour");

    const versioned = { ...headers, [FILE_PROTOCOL_HEADER]: String(FILES_PROTOCOL) };
    const manifest = await fetch(`http://${endpoint}${route}/manifest`, { headers: versioned });
    t.eq(manifest.status, 200, "the current peer can read the colour snapshot");
    const { seq, epoch } = await manifest.json() as { seq: number; epoch: number };
    const edited = await fetch(`http://${endpoint}${route}/sync`, {
      method: "POST", headers: versioned, body: JSON.stringify({ type: "actions", epoch, actions: [{
        id: randomUUID(), epoch, baseSeq: seq, ops: [{ k: "pageBackground", id: second, value: "#D4A55C" }],
      }] }),
    });
    const { messages } = await edited.json() as { messages: { type: string }[] };
    t.ok(messages.some(m => m.type === "ack"), "the host accepted the peer colour");
    const peerColor = `window.canvasHost.pages.find(p => p.id === ${JSON.stringify(second)})?.background`;
    await canvas.waitFor(`${peerColor} === '#D4A55C'`, "the peer colour arrived in the canvas");

    await canvas.a.post("/api/history/undo");
    await canvas.waitFor(`${background} === 'rgb(24, 24, 27)'`, "undo resets the local colour");
    t.eq(await canvas.ev(peerColor), "#D4A55C", "undo preserves the peer colour");
    await canvas.a.post("/api/history/redo");
    await canvas.waitFor(`${background} === 'rgb(36, 104, 172)'`, "redo restores the shared colour");
    await canvas.waitFor("window.canvasCloudFile?.pending === 0", "the host confirmed the redo");
    const currentManifest = await (await fetch(`http://${endpoint}${route}/manifest`, { headers: versioned })).json() as { seq: number };
    const renamed = await fetch(`http://${endpoint}${route}/sync`, {
      method: "POST", headers: versioned, body: JSON.stringify({ type: "actions", epoch, actions: [{
        id: randomUUID(), epoch, baseSeq: currentManifest.seq,
        ops: [{ k: "page", id: first, value: { v: { name: "Peer name" } } }],
      }] }),
    });
    const peerRename = await renamed.json() as { messages: { type: string }[] };
    t.ok(peerRename.messages.some(m => m.type === "ack"), "the host accepted the peer rename");
    const localName = `window.canvasHost.pages.find(p => p.id === ${JSON.stringify(first)})?.name`;
    await canvas.waitFor(`${localName} === 'Peer name'`, "the peer rename arrived in the canvas");
    try {
      await canvas.a.post("/api/history/undo");
      t.ok(false, "undo of rename and recolour must report the peer rename conflict");
    } catch (e) {
      t.eq((e as Error & { status?: number }).status, 409, "undo reports a conflict");
    }
    t.eq(await canvas.ev(localName), "Peer name", "undo preserves the peer name");
    t.eq(await canvas.ev(background), "rgb(36, 104, 172)", "undo leaves the compound edit's colour intact");
    const legacyManifest = await fetch(`http://${endpoint}${route}/manifest`, { headers });
    t.eq(legacyManifest.status, 426, "the older reader gets an upgrade response");
    const evidence = "qa/out/evidence/issue-14";
    const png = await canvas.shot();
    const { width, data } = decodePng(png);
    const pixel = (800 * width + 900) * 4;
    t.eq(Array.from(data.subarray(pixel, pixel + 3)), [36, 104, 172], "the background colour is visible in the screenshot");
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(path.join(evidence, "cloud-page-background.png"), png);
  } finally {
    legacy?.close();
    await tab?.close();
    if (file) await t.a.post("/api/cloud/files/close", { file });
    await t.a.post("/api/cloud/host/wipe", { hostId: host.hostId });
  }
});

sc("page background", "page styles select instance layers and replace a color in one undo step", {
  covers: ["page-styles:colors", "page-styles:text", "page-styles:selection", "page-styles:replace", "page-styles:undo"],
  skip: { visual: "Checks the styles API and the Layers panel selection command used by the native inspector." },
}, async (t: T) => {
  await t.showPage("components");
  const url = "/api/page-styles?page=components";
  const before = await t.a.get(url);
  const color = before.colors.find((row: { value: string }) => row.value === "#FFFFFF");
  t.ok(color?.ids?.includes("inst_plain/cmp_button_label"), "an instance's inherited layer is counted");
  t.eq(color.count, color.ids.length, "the count is the number of layers");
  t.ok(before.text.some((row: { family: string; ids: string[] }) => row.family === "Inter" && row.ids.includes("inst_plain/cmp_button_label")), "the instance's text style is listed");
  await t.ev(`window.canvasHost.emit("cmd", { cmd: "layers", op: "select", ids: ${JSON.stringify(color.ids)} })`);
  t.eq(await t.sel(), color.ids, "the Layers command selects every match");
  await t.a.post("/api/page-styles", { page: "components", rev: before.rev, from: color.value, to: "#154778" });
  const changed = await t.a.get(url);
  t.eq(changed.colors.find((row: { value: string }) => row.value === "#154778")?.ids, color.ids, "every matching layer takes the new color");
  await t.a.post("/api/history/undo");
  t.eq((await t.a.get(url)).colors, before.colors, "one undo restores the whole row");
});

sc("export", "export the page boards into one folder", {
  covers: ["page-styles:export"],
  skip: { visual: "Checks the exact board ids and named SVG files the page inspector's export request produces." },
}, async (t: T) => {
  const dir = fs.mkdtempSync(path.join(t.file, "page-export-"));
  try {
    const result = await t.a.post("/api/export", { file: t.file, page: "components", format: "svg", scale: 3, dir });
    t.eq(result.files.map((file: { id: string }) => file.id), ["cmp_main", "cmp_inst"], "only top-level boards on the requested page");
    t.eq(fs.readdirSync(dir).sort(), ["Instances.svg", "Main components.svg"], "board names at the vector's fixed scale");
    t.eq(result.files[0].width, 520, "SVG exports at 1x");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// End to end for a Cloudflare Cloud, all on this Mac: no Cloudflare account, no Swift, no app window.
//   The packaged Worker (scripts/build-cloudflare-worker.sh, dist/) runs under `wrangler dev --local` on a free loopback
//   port with test secrets. A Canvas server is its owner, bootstrapped as the installer does (POST /v1/bootstrap with the
//   owner token whose sha256 is OWNER_BOOTSTRAP_HASH), its hosted:<id> secret in a secrets file. The Worker is on
//   http://127.0.0.1:<port>, so the server gets CANVAS_TEST_CF_ORIGIN (src/cloud-secrets.ts testOriginOk): a test-only
//   origin that counts only with a secrets file, never with the Keychain the app uses.
//   A stand-in shell connects over the bridge with the per-launch secret the server read from stdin and answers
//   share.confirm as Bridge.swift does (approvalHash of the shown parameters plus the secret).
//   A synthetic two-page file with an image moves into the Cloud, is read back and edited; it is shared by link; a guest in
//   headless Chrome comments; the comment reaches the app; password mode, the comment rate limit and stop sharing.
// Run: node qa/cloudflare-e2e.ts      Screenshots: qa/out/cloudflare-e2e/ (or CANVAS_E2E_EVIDENCE=<folder>).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT, freePort, sleep, startServer, type Scratch } from "./lib.ts";
import { launchChrome, type Chrome, type Page } from "../fidelity/cdp.ts";
import { encodePng } from "../src/export.ts";
import { approvalHash, type ApprovalAction, type ApprovalParams } from "../cloud/protocol-share.ts";
import { newSecret } from "../cloud/adapters/mac/host.ts";

const PKG = path.join(ROOT, "cloud", "adapters", "cloudflare");
const EVIDENCE = process.env.CANVAS_E2E_EVIDENCE || path.join(ROOT, "qa", "out", "cloudflare-e2e");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-cf-e2e-")));
let failed = 0;
const line = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failed++; return ok; };
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 10_000) => {
  const t0 = Date.now();
  for (;;) {
    if (await ok()) return Date.now() - t0;
    if (Date.now() - t0 > ms) throw new Error(`timed out (${ms} ms) waiting for ${what}`);
    await sleep(40);
  }
};
const pgrep = (pattern: string) => { try { return execFileSync("pgrep", ["-f", "--", pattern], { encoding: "utf8" }).trim().split("\n").filter(Boolean); } catch { return []; } };

let wrangler = null as ChildProcess | null;
let server = null as Scratch | null;
let chrome = null as Chrome | null;
let mcp = null as Client | null;
let shellAbort = null as AbortController | null;
const wranglerLog: { at: number; text: string }[] = [];

function stopWrangler() {
  if (!wrangler || wrangler.exitCode !== null) return;
  try { process.kill(-wrangler.pid!, "SIGTERM"); } catch { /* gone */ }
}

// ---------- the fixture: two pages, three boards, an image ----------

function fixture(dir: string) {
  const pkg = path.join(dir, "Share Demo.canvas");
  fs.mkdirSync(path.join(pkg, "media"), { recursive: true });
  const px = Buffer.alloc(64 * 64 * 3);
  for (let i = 0; i < 64 * 64; i++) { px[i * 3] = 240; px[i * 3 + 1] = (i % 64) * 4; px[i * 3 + 2] = 40; }
  const image = encodePng({ width: 64, height: 64, channels: 3, data: px });
  fs.writeFileSync(path.join(pkg, "media", "photo.png"), image);
  const doc = { version: "2.21", children: [
    { type: "frame", id: "Brd01", name: "Welcome", x: 0, y: 0, width: 400, height: 300, fill: "#ffffff", layout: "none", children: [
      { type: "text", id: "Hdl01", name: "Headline", x: 40, y: 30, content: "Hello", fontSize: 28, fill: "#111111" },
      { type: "rectangle", id: "Cta01", name: "Button", x: 40, y: 200, width: 200, height: 60, fill: "#2255ff", cornerRadius: 12 },
      { type: "rectangle", id: "Img01", name: "Photo", x: 280, y: 40, width: 100, height: 100, fill: { type: "image", url: "media/photo.png" } },
    ] },
    { type: "frame", id: "Brd02", name: "Details", x: 460, y: 0, width: 400, height: 300, fill: "#f4f4f4", layout: "none", children: [
      { type: "rectangle", id: "Box02", name: "Card", x: 50, y: 50, width: 300, height: 200, fill: "#ffcc00" },
    ] },
    { type: "frame", id: "Brd03", name: "Settings", x: 0, y: 400, width: 300, height: 200, fill: "#ffffff", layout: "none", children: [
      { type: "text", id: "Txt03", name: "Label", x: 20, y: 20, content: "Settings", fontSize: 20, fill: "#222222" },
    ] },
  ] };
  fs.writeFileSync(path.join(pkg, "document.json"), JSON.stringify(doc));
  fs.writeFileSync(path.join(pkg, "widgets.json"), JSON.stringify({ version: 1, widgets: [], pages: [
    { id: "home", name: "Home", boards: ["Brd01", "Brd02"] },
    { id: "second", name: "Second", boards: ["Brd03"] },
  ] }));
  return { pkg, image };
}

// ---------- the stand-in shell: the bridge, answering share.confirm as Bridge.swift does ----------

type Asked = { action: ApprovalAction; params: ApprovalParams };
function shellAnswers(base: string, shellSecret: string) {
  const client = "qa-shell-" + randomBytes(4).toString("hex");
  const asked: Asked[] = [];
  let mode = "allow" as "allow" | "deny" | "wrong-secret";
  shellAbort = new AbortController();
  const ack = (id: string, result: unknown) => fetch(`${base}/api/ack`, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify({ client, id, ok: true, result }) });
  const ready = (async () => {
    const r = await fetch(`${base}/api/bridge/events?role=shell&client=${client}`, { signal: shellAbort!.signal });
    const reader = r.body!.getReader();
    let buf = "";
    let hello: () => void = () => {};
    const helloSeen = new Promise<void>((res) => { hello = res; });
    (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        buf += Buffer.from(value!).toString("utf8");
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = chunk.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("");
          if (!data) continue;
          const m = JSON.parse(data);
          if (m.type === "hello") { hello(); continue; }
          if (m.type !== "cmd") continue;
          if (m.op !== "share.confirm") { void ack(m.id, {}); continue; }
          const a = m.args;
          asked.push({ action: a.action, params: a.params });
          const sameHash = a.paramsHash === await approvalHash(a.action, a.params);
          const allow = sameHash && mode === "allow";
          void ack(m.id, { id: a.id, action: a.action, paramsHash: a.paramsHash, allow, shellSecret: mode === "wrong-secret" ? "x".repeat(43) : shellSecret });
        }
      }
    })();
    await helloSeen;
  })();
  return { ready, asked, set: (m: typeof mode) => { mode = m; } };
}

async function main() {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  // 1. Build the Worker bundle and run it locally.
  execFileSync("sh", [path.join(ROOT, "scripts", "build-cloudflare-worker.sh")], { stdio: ["ignore", "ignore", "inherit"] });
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG, "dist", "worker.json"), "utf8"));
  line(manifest.main_module === "index.js" && manifest.modules.length >= 3, `the Worker bundle builds: ${manifest.modules.length} modules`);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const installId = randomUUID();
  const ownerToken = newSecret("ccd");
  const vars: Record<string, string> = {
    PEPPER: randomBytes(32).toString("base64url"), COOKIE_KEY: randomBytes(32).toString("base64url"),
    OWNER_BOOTSTRAP_HASH: createHash("sha256").update(ownerToken).digest("hex"), INSTALL_ID: installId, PLAN: "free", CAPS: "{}",
  };
  wrangler = spawn("pnpm", ["exec", "wrangler", "dev", "dist/index.js", "--no-bundle", "--local", "--ip", "127.0.0.1", "--port", String(port),
    "--inspector-port", "0", "--persist-to", path.join(tmp, "wrangler"), "--show-interactive-dev-session=false",
    ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], {
    cwd: PKG, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
  for (const s of [wrangler.stdout!, wrangler.stderr!]) s.on("data", (d) => wranglerLog.push({ at: Date.now(), text: String(d) }));
  await until("the Worker", async () => (await fetch(`${origin}/v1/info`).then((r) => r.json()).catch(() => null) as any)?.hostId === installId, 60_000)
    .catch((e) => { console.log(wranglerLog.map((l) => l.text).join("").slice(-2000)); throw e; });
  line(true, `wrangler dev serves the bundle on ${origin.replace(/\d+$/, "<port>")}`);

  // 2. The owner, as the installer makes it: bootstrap with the owner token, then hosted:<id> = {token, origin}.
  const boot = await fetch(`${origin}/v1/bootstrap`, { method: "POST", headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" }, body: JSON.stringify({ device: { name: "Test Mac" } }) });
  const bootJ = await boot.json() as any;
  line(boot.status === 200 && bootJ.hostId === installId && bootJ.me?.role === "owner", `the owner is bootstrapped (${boot.status}, ${bootJ.me?.role})`);
  const again = await fetch(`${origin}/v1/bootstrap`, { method: "POST", headers: { authorization: `Bearer ${newSecret("ccd")}`, "content-type": "application/json" }, body: "{}" });
  line(again.status === 401, `another token cannot bootstrap (${again.status})`);
  const home = path.join(tmp, "home");
  const dir = path.join(home, "Designs");
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(tmp, "secrets.json");
  fs.writeFileSync(secretsFile, JSON.stringify({ [`hosted:${installId}`]: JSON.stringify({ token: ownerToken, origin }) }), { mode: 0o600 });
  const shellSecret = randomBytes(32).toString("base64url");
  server = await startServer(dir, {
    HOME: home, CANVAS_STATE_DIR: path.join(tmp, "state"), CANVAS_CLOUD_SECRETS_FILE: secretsFile, CANVAS_TEST_CF_ORIGIN: origin,
    CANVAS_SHELL_SECRET_STDIN: "1", CANVAS_COMMENT_NAME: "Ben", CANVAS_SHARE_AUTO_MS: "1500",
  }, { stdin: shellSecret });
  const s = server;
  const shell = shellAnswers(s.base, shellSecret);
  await shell.ready;
  const cloud = `canvas-cloud://${installId}`;
  // The shell adds the Cloud as it does after an install: in its settings list.
  const shellClient = (await (await fetch(`${s.base}/api/bridge/status`)).json() as any).shell?.client;
  const st = await fetch(`${s.base}/api/state`, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify({ client: shellClient, role: "shell", seq: 1, settings: { clouds: [{ url: cloud }], cloudsRev: 1 } }) });
  line(st.ok, `the shell posts its Cloud list (${st.status})`);
  const call = async (p: string, body?: unknown) => {
    const r = await fetch(s.base + p, { method: body === undefined ? "GET" : "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let j: any; try { j = JSON.parse(text); } catch { j = text; }
    return { status: r.status, j };
  };
  const status = (await call(`/api/cloud/status?fresh=1&url=${encodeURIComponent(cloud)}`)).j;
  const me = status.clouds?.find?.((c: any) => c.url === cloud) ?? status;
  line(me.status === "connected" && me.role === "owner" && me.kind === "cloudflare", `the Cloud reads connected, owner, cloudflare (${me.status}, ${me.role}, ${me.kind})`);

  // 3. Move the fixture in, read it back, edit it.
  const { pkg, image } = fixture(dir);
  const docBefore = fs.readFileSync(path.join(pkg, "document.json"), "utf8");
  let sourceGoneAt = 0;
  const watch = setInterval(() => { if (!sourceGoneAt && !fs.existsSync(pkg)) sourceGoneAt = Date.now(); }, 5);
  const moved = await call(`/api/cloud/files/move?file=${encodeURIComponent(pkg)}`, { cloud });
  clearInterval(watch);
  if (!sourceGoneAt && !fs.existsSync(pkg)) sourceGoneAt = Date.now();
  if (!line(moved.status === 200 && moved.j.verified === true, `move_to_cloud's route moves the file in, verified (${moved.status} ${moved.status === 200 ? "" : JSON.stringify(moved.j).slice(0, 300)})`)) throw new Error("move failed");
  const completeAt = wranglerLog.find((l) => /POST \/v1\/files\/[0-9a-f-]+\/import\/complete 200/.test(l.text))?.at ?? Infinity;
  line(sourceGoneAt > 0 && sourceGoneAt >= completeAt, `the local source stayed until the Cloud confirmed the import (${sourceGoneAt ? `gone ${sourceGoneAt - completeAt} ms after import/complete` : "still there"})`);
  line(fs.existsSync(path.join(home, ".Trash")) && fs.readdirSync(path.join(home, ".Trash")).some((n) => n.startsWith("Share Demo")), "and then went to the Trash");
  const file = moved.j.file as string, fileId = moved.j.id as string;
  line(fs.readFileSync(path.join(file, "document.json"), "utf8") === docBefore, "the Cloud copy's document is byte for byte the source's");
  const readback = async (name: string) => {
    const target = path.join(tmp, name + ".canvas");
    const r = await call("/api/cloud/files/download", { cloud, id: fileId, target, move: false });
    if (r.status !== 200) throw new Error(`download: ${r.status} ${JSON.stringify(r.j)}`);
    return r.j.file as string;
  };
  const back1 = await readback("readback-1");
  line(fs.readFileSync(path.join(back1, "document.json"), "utf8") === docBefore && fs.readFileSync(path.join(back1, "media", "photo.png")).equals(image),
    "a fresh download from the Worker has the same document and image bytes");
  const upd = await call(`/api/update?file=${encodeURIComponent(file)}`, { file, id: "Hdl01", props: { content: "Hello from the Cloud" } });
  line(upd.status === 200, `an edit through the file's socket (${upd.status})`);
  await until("the edit in the Worker", async () => {
    const t = await readback("readback-" + randomBytes(3).toString("hex"));
    return fs.readFileSync(path.join(t, "document.json"), "utf8").includes("Hello from the Cloud");
  }, 10_000).then((ms) => line(true, `the edit is in the Worker's copy (${ms} ms)`), (e) => line(false, (e as Error).message));

  // 4. Share by link, with the native approval.
  const boards = ["Brd01", "Brd02", "Brd03"];
  shell.set("wrong-secret");
  const forged = await call("/api/share/publish", { file, mode: "link", scope: { boards } });
  line(forged.status === 403 && forged.j.code === "denied", `an approval without the launch secret is refused (${forged.status} ${forged.j.code})`);
  line(!(await call(`/api/share?file=${encodeURIComponent(file)}`)).j.shared, "and nothing was shared");
  shell.set("allow");
  const pub = await call("/api/share/publish", { file, mode: "link", scope: { boards } });
  if (!line(pub.status === 200 && typeof pub.j.url === "string", `publish by link (${pub.status} ${pub.status === 200 ? pub.j.url.replace(/127\.0\.0\.1:\d+/, "<worker>") : JSON.stringify(pub.j)})`)) throw new Error("publish failed");
  const lastAsk = shell.asked.at(-1)!;
  line(lastAsk.action === "publish" && JSON.stringify(lastAsk.params.boards) === JSON.stringify(boards) && lastAsk.params.mode === "link", `the app was asked to approve exactly: publish, link, ${boards.length} boards`);
  const url = pub.j.url as string;
  const shareId = url.split("/s/")[1];
  const pageRes = await fetch(url);
  const html = await pageRes.text();
  const h = pageRes.headers;
  line(pageRes.status === 200 && html.includes(`data-share="${shareId}"`), `anyone opens the link (${pageRes.status})`);
  line(/default-src 'none'/.test(h.get("content-security-policy") ?? "") && /frame-ancestors 'none'/.test(h.get("content-security-policy") ?? "")
    && h.get("cache-control") === "no-store" && h.get("referrer-policy") === "no-referrer" && /noindex/.test(h.get("x-robots-tag") ?? "") && h.get("x-content-type-options") === "nosniff",
    "with CSP, no-store, no-referrer, noindex and nosniff");
  let data = await (await fetch(`${url}/data`)).json() as any;
  line(data.boards?.length === 3 && data.boards.filter((b: any) => b.pageLabel === "Home").length === 2 && data.boards.some((b: any) => b.pageLabel === "Second"),
    `data lists 3 boards on pages ${[...new Set(data.boards?.map((b: any) => b.pageLabel))].join(" and ")}`);
  const pngUrl = `${url}/v/${data.version}/b/0.png`;
  const png = Buffer.from(await (await fetch(pngUrl)).arrayBuffer());
  line(png.subarray(1, 4).toString() === "PNG" && png.readUInt32BE(16) === data.boards[0].w, `board 0 is a ${png.readUInt32BE(16)} x ${png.readUInt32BE(20)} PNG`);
  let boxes = await (await fetch(`${url}/v/${data.version}/l/0`)).json() as any[];
  line(Array.isArray(boxes) && boxes.length >= 3 && boxes.every((b) => /^l\d+$/.test(b.l) && !("node" in b) && !("board" in b)), `board 0 has ${boxes.length} opaque layer boxes, no node ids`);
  line(!JSON.stringify(boxes).includes("Cta01") && !JSON.stringify(data).includes("Brd01"), "no private id is served");

  // 5. A guest in a real browser.
  const events: { at: number; event: string }[] = [];
  const sseAbort = new AbortController();
  void (async () => {
    const r = await fetch(`${s.base}/events?file=${encodeURIComponent(file)}`, { signal: sseAbort.signal });
    const reader = r.body!.getReader();
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return;
      for (const m of Buffer.from(value!).toString("utf8").matchAll(/^event: (\w+)/gm)) events.push({ at: Date.now(), event: m[1] });
    }
  })();
  chrome = await launchChrome();
  const page = await chrome.newPage();
  const shot = async (p: Page, name: string) => fs.writeFileSync(path.join(EVIDENCE, name), await p.shot(1280, 800, 1));
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.goto(url);
  await page.eval(`new Promise((r) => { const t = setInterval(() => { const i = [...document.querySelectorAll('.board img')]; if (i.length === 3 && i.every((x) => x.complete && x.naturalWidth)) { clearInterval(t); r(); } }, 50); })`, 20_000);
  line(true, "the viewer draws all 3 boards");
  await shot(page, "1-viewer.png");
  // The Button layer of board 0: x 40..240, y 200..260 of 400 x 300.
  const clickLayer = async (p: Page) => {
    const pt = await p.eval(`(() => { const r = document.querySelectorAll('.board')[0].getBoundingClientRect(); return { x: r.left + r.width * 140 / 400, y: r.top + r.height * 230 / 300 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await p.eval(`new Promise((r, j) => { const t0 = Date.now(); const t = setInterval(() => { if (document.querySelector('.composer textarea')) { clearInterval(t); r(); } else if (Date.now() - t0 > 5000) { clearInterval(t); j(new Error('no composer')); } }, 30); })`);
  };
  const typeComment = async (p: Page, text: string) => {
    await p.eval(`document.querySelector('.composer textarea').focus()`);
    await p.send("Input.insertText", { text });
    await p.eval(`[...document.querySelectorAll('.composer button')].find((b) => b.textContent === 'Send').click()`);
  };
  const waitFor = (p: Page, js: string, ms = 5000) => p.eval(`new Promise((r, j) => { const t0 = Date.now(); const t = setInterval(() => { const v = (${js}); if (v) { clearInterval(t); r(v); } else if (Date.now() - t0 > ${ms}) { clearInterval(t); j(new Error('timed out: ' + ${JSON.stringify(js)})); } }, 30); })`);
  await clickLayer(page);
  line(true, "a click on a layer opens the composer");
  await typeComment(page, "Can the button be green?");
  const asked = await waitFor(page, `document.querySelector('.dialog h2')?.textContent`).catch(() => null);
  line(asked === "How should we call you?", `the first comment asks the name: "${asked}"`);
  await shot(page, "2-name-prompt.png");
  await page.eval(`document.querySelector('.dialog input').focus()`);
  await page.send("Input.insertText", { text: "Anna" });
  const sentAt = Date.now();
  await page.eval(`[...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Continue').click()`);
  const pinned = await waitFor(page, `document.querySelector('.pin')`, 8000).then(() => true, () => false);
  line(pinned, "the comment is sent and its pin shows");
  await shot(page, "3-comment-sent.png");

  // 6. It arrives in the app.
  const comments = async () => (await call(`/api/comments?file=${encodeURIComponent(file)}`)).j;
  const guestThreads = async () => ((await comments()).threads ?? []).filter((t: any) => t.comments?.[0]?.author?.guest);
  const arrived = await until("the guest thread in the app", async () => (await guestThreads()).length === 1, 5000).then(() => Date.now() - sentAt, () => -1);
  const g = (await guestThreads())[0];
  line(arrived >= 0 && arrived < 2000, `the guest comment is in the app ${arrived} ms after Send`);
  line(g?.anchor?.nodeId === "Cta01" && g?.anchor?.board === "Brd01" && g.comments[0].author.name === "Anna" && g.comments[0].body === "Can the button be green?",
    `on the right layer (${g?.anchor?.board}/${g?.anchor?.nodeId}), by Anna, with the text`);
  const ev = events.find((e) => e.event === "comments" && e.at >= sentAt);
  line(!!ev && ev.at - sentAt < 2000, `the page's event stream said "comments" ${ev ? ev.at - sentAt : "never"} ms after Send`);
  mcp = new Client({ name: "cloudflare-e2e", version: "1" });
  const health = await (await fetch(`${s.base}/health`)).json() as any;
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "mcp/server.ts")], stderr: "pipe",
    env: { ...process.env as Record<string, string>, HOME: home, CANVAS_MCP_NO_SPAWN: "1", CANVAS_PORT: String(s.port), CANVAS_MCP_WANT_VERSION: health.version } }));
  const listed = await mcp.callTool({ name: "list_comments", arguments: { file } });
  const listedText = (listed.content as any[]).map((c) => c.text ?? "").join("");
  const lj = JSON.parse(listedText.slice(listedText.indexOf("{")));
  const gc = (lj.data ?? lj).threads?.flatMap((t: any) => t.comments).find((c: any) => c.guest);
  line(!listed.isError && gc?.untrusted === true && gc.author === "Anna" && gc.body === undefined && !listedText.includes("button be green"), "MCP list_comments marks it guest and untrusted, and withholds the text") || console.log(listedText.slice(0, 1500));

  // The name stays for this tab, and a new tab asks again.
  await page.goto(url);
  await waitFor(page, `document.querySelectorAll('.board img').length === 3`);
  const kept = await page.eval(`sessionStorage.getItem('canvas-guest-name:${shareId}')`);
  line(kept === "Anna", `after a reload the tab still knows the name (${kept})`);
  await clickLayer(page);
  await typeComment(page, "Second note");
  const noAsk = await waitFor(page, `document.querySelectorAll('.pin').length === 2 || document.querySelector('.dialog')`, 8000).then(() => page.eval(`!document.querySelector('.dialog') && document.querySelectorAll('.pin').length === 2`), () => false);
  line(noAsk === true, "and comments again without asking");
  await shot(page, "4-after-reload.png");

  // The guest drags the top pin (both sit on the Button) onto the Card of board 1; the app gets the move, and only that
  // thread moved. The owner moves it onto the Headline (MCP move_comment), and the guest's page follows on its next sync.
  const from = await page.eval(`(() => { const r = document.querySelector('.pin[aria-label="Your comment 1"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, tipX: r.left, tipY: r.bottom }; })()`);
  const to = await page.eval(`(() => { const r = document.querySelectorAll('.board')[1].getBoundingClientRect(); return { x: r.left + r.width * 200 / 400, y: r.top + r.height * 150 / 300 }; })()`);
  const grab = { x: from.x - from.tipX, y: from.y - from.tipY };
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
  for (let i = 1; i <= 8; i++) await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x + (to.x + grab.x - from.x) * i / 8, y: from.y + (to.y + grab.y - from.y) * i / 8, button: "left", buttons: 1 });
  const movedAt = Date.now();
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x + grab.x, y: to.y + grab.y, button: "left", clickCount: 1 });
  const onCard = async () => (await guestThreads()).filter((t: any) => t.anchor?.nodeId === "Box02");
  const pinMoved = await until("the guest's move in the app", async () => (await onCard()).length > 0, 5000).then(() => Date.now() - movedAt, () => -1);
  const both = await guestThreads(), mt = (await onCard())[0];
  line(pinMoved >= 0 && pinMoved < 2000 && both.length === 2 && (await onCard()).length === 1 && mt?.anchor?.board === "Brd02" && Math.abs(mt.anchor.x - 0.5) < 0.01,
    `the guest drags a pin onto another board's layer and the app has it ${pinMoved} ms later, the other thread unmoved (${both.map((t: any) => t.anchor?.nodeId).join(", ")})`);
  await shot(page, "4b-pin-moved.png");
  const back = await mcp!.callTool({ name: "move_comment", arguments: { file, threadId: mt?.id, nodeId: "Hdl01", x: 0.25, y: 0.75 } });
  await page.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  const followed = await waitFor(page, `(() => { const r = JSON.parse(sessionStorage.getItem('canvas-guest-receipts:${shareId}') || '[]'); return r.some((x) => x.n === 0 && !x.hidden && x.fx === 0.25 && x.fy === 0.75); })()`, 8000).then(() => true, () => false);
  line(!back.isError && followed, "the owner moves it with move_comment and the guest's pin follows");
  await shot(page, "4c-pin-followed.png");

  // The link keeps itself current: an agent's edit becomes a new version by itself after the debounce, with no approval,
  // the guest's comments kept, and the open page picks it up without a reload.
  const asksBefore = shell.asked.length, threadsBefore = (await guestThreads()).length, v0 = data.version;
  const edited = await mcp!.callTool({ name: "set_node_props", arguments: { file, id: "Txt03", props: { content: "Settings, updated" } } });
  const autoMs = await until("the link's own new version", async () => ((await (await fetch(`${url}/data`)).json()) as any).version > v0, 20_000).then((ms) => ms, () => -1);
  const newer = await (await fetch(`${url}/data`)).json() as any;
  const auto = (await call(`/api/share?file=${encodeURIComponent(file)}`)).j.autoUpdate;
  line(!edited.isError && autoMs >= 0 && newer.version === v0 + 1 && shell.asked.length === asksBefore,
    `an MCP edit made version ${newer.version} by itself ${autoMs} ms later, nothing asked, at the same link`);
  line(auto?.on === true && auto.lastVersion === newer.version && auto.lastError === null && JSON.stringify(auto.scope) === JSON.stringify({ boards }),
    `get_share reports it (${JSON.stringify(auto)})`);
  line((await guestThreads()).length === threadsBefore && typeof newer.updatedAt === "string", `the guest threads are kept (${threadsBefore}) and /data says when it updated`);
  await page.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  const swapped = await waitFor(page, `(() => { const r = JSON.parse(sessionStorage.getItem('canvas-guest-receipts:${shareId}') || '[]'); return document.querySelector('.updated')?.textContent?.startsWith('Updated') && r.length === 2 && r.every((x) => x.version === ${v0 + 1}) && document.querySelectorAll('.pin').length === 2; })()`, 10_000).then(() => true, () => false);
  line(swapped, "the open page moved to the new version without a reload, both of the guest's pins on it");
  await shot(page, "4d-auto-updated.png");
  data = newer;
  boxes = await (await fetch(`${url}/v/${data.version}/l/0`)).json() as any[];
  const tab2 = await chrome.newPage();
  await tab2.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await tab2.goto(url);
  await waitFor(tab2, `document.querySelectorAll('.board img').length === 3`);
  await clickLayer(tab2);
  await typeComment(tab2, "From a new tab");
  const asked2 = await waitFor(tab2, `document.querySelector('.dialog h2')?.textContent`).catch(() => null);
  line(asked2 === "How should we call you?" && (await tab2.eval(`document.querySelectorAll('.pin').length`)) === 0, "a new tab asks the name again and shows none of the other tab's pins");
  await shot(tab2, "5-new-tab-asks.png");
  await tab2.eval(`[...document.querySelectorAll('.dialog button')].find((b) => b.textContent === 'Cancel').click()`);
  await chrome.stop();
  chrome = null;
  sseAbort.abort();

  // 7a. The comment rate limit: 10 in a minute from one address.
  const csrf = data.csrf as string;
  const post = (i: number) => fetch(`${url}/comments`, { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ csrf, nonce: randomBytes(16).toString("base64url"), name: "Ben", body: `Flood ${i}`, n: 0, layer: boxes[0].l, fx: 0.5, fy: 0.5, version: data.version }) }).then((r) => r.status);
  // The same nonce twice (a retry after a lost answer) is one thread with one receipt.
  const nonce = randomBytes(16).toString("base64url");
  const once = () => fetch(`${url}/comments`, { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ csrf, nonce, name: "Ben", body: "Retried", n: 0, layer: boxes[0].l, fx: 0.5, fy: 0.5, version: data.version }) }).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) as any }));
  const [r1, r2] = [await once(), await once()];
  await sleep(300);
  const retried = (await guestThreads()).filter((t: any) => t.comments[0].body === "Retried");
  line(r1.status === 200 && r2.status === 200 && r1.j.id === r2.j.id && retried.length === 1, `a retried comment (same nonce) is one thread with the same receipt (${r1.status}, ${r2.status}, ${retried.length} thread)`);
  line(r1.j && Object.keys(r1.j).every((k) => !["file", "board", "node", "page", "thread"].includes(k)), `the receipt says nothing private (${Object.keys(r1.j ?? {}).join(", ")})`);
  const before = (await call(`/api/share?file=${encodeURIComponent(file)}`)).j.guestThreads;
  const codes: number[] = [];
  for (let i = 0; i < 10; i++) codes.push(await post(i));
  const ok = codes.filter((c) => c === 200).length, limited = codes.filter((c) => c === 429).length;
  const after = (await call(`/api/share?file=${encodeURIComponent(file)}`)).j.guestThreads;
  line(ok + limited === 10 && limited >= 4 && ok + 4 <= 6, `10 comments in a minute: ${ok} accepted, ${limited} refused (the browser's 2 and the retried 2 count too; 6 a minute)`);
  line(after - before === ok, `the share's own count rose by exactly the accepted ones (${before} -> ${after})`);
  const crossSite = await fetch(`${url}/comments`, { method: "POST", headers: { origin: "https://example.com", "content-type": "application/json" }, body: "{}" });
  line(crossSite.status === 403, `a comment from another origin is refused (${crossSite.status})`);

  // 7b. Password mode.
  const setPassword = (pw: string) => {
    const all = JSON.parse(fs.readFileSync(secretsFile, "utf8"));
    all[`share-pw:${shareId}`] = JSON.stringify({ password: pw });
    fs.writeFileSync(secretsFile, JSON.stringify(all), { mode: 0o600 });
  };
  setPassword("correct horse 1");
  const pw = await call("/api/share/access", { file, mode: "password" });
  line(pw.status === 200 && pw.j.mode === "password" && shell.asked.at(-1)?.action === "set-password", `password mode, approved in the app (${pw.status} ${pw.j.mode ?? JSON.stringify(pw.j)})`);
  const ask = await fetch(url);
  const askHtml = await ask.text();
  const formCsrf = /name="csrf" value="([^"]+)"/.exec(askHtml)?.[1] ?? "";
  line(ask.status === 200 && askHtml.includes("needs a password") && (await fetch(`${url}/data`)).status === 404 && (await fetch(pngUrl)).status === 404,
    "the page asks for the password; data and pictures are 404 without it");
  const unlockWith = (csrf: string, password: string) => fetch(`${url}/unlock`, { method: "POST", redirect: "manual", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, password }) });
  const unlock = (password: string) => unlockWith(formCsrf, password);
  const attempts = () => {
    const dirDo = path.join(tmp, "wrangler", "v3", "do");
    const files = fs.existsSync(dirDo) ? (fs.readdirSync(dirDo, { recursive: true }) as string[]).filter((f) => /Share/.test(f) && f.endsWith(".sqlite")) : [];
    let n = 0;
    for (const f of files) {
      const db = new DatabaseSync(path.join(dirDo, f), { readOnly: true });
      try { n += (db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM unlock_attempts").get() as any).n; } catch { /* another table set */ } finally { db.close(); }
    }
    return n;
  };
  const a0 = attempts();
  const wrong = await unlock("wrong guess");
  const wrongHtml = await wrong.text();
  line(wrong.status === 401 && wrongHtml.includes("not right") && !wrong.headers.get("set-cookie"), `a wrong password is refused (${wrong.status}), no cookie`);
  const a1 = await until("the attempt counted", () => attempts() > a0, 3000).then(() => attempts(), () => attempts());
  line(a1 === a0 + 1, `and the Share object counted the attempt (${a0} -> ${a1})`);
  const right = await unlock("correct horse 1");
  const cookie = (right.headers.get("set-cookie") ?? "").split(";")[0];
  line(right.status === 303 && cookie.startsWith(`__Host-s${shareId}=`) && /HttpOnly/i.test(right.headers.get("set-cookie") ?? "") && /Secure/i.test(right.headers.get("set-cookie") ?? ""),
    `the right password gives a Secure HttpOnly __Host- cookie (${right.status})`);
  const withCookie = (u: string) => fetch(u, { headers: { cookie } });
  const d2 = await withCookie(`${url}/data`);
  const d2j = await d2.json() as any;
  line(d2.status === 200 && (await withCookie(`${url}/v/${d2j.version}/b/0.png`)).status === 200, "the cookie opens data and pictures");
  setPassword("correct horse 2");
  const changed = await call("/api/share/access", { file, mode: "password", password: true });
  line(changed.status === 200, `the password is changed (${changed.status})`);
  line((await withCookie(`${url}/data`)).status === 404 && (await withCookie(`${url}/v/${d2j.version}/b/0.png`)).status === 404, "the old cookie is now a 404");

  // 7c. Stop sharing.
  // The password form's CSRF token is bound to the share's generation, which the change bumped: read the form again.
  const staleForm = await unlock("correct horse 2");
  line(staleForm.status === 403, `the form from before the change is refused (${staleForm.status})`);
  const fresh = await unlockWith(/name="csrf" value="([^"]+)"/.exec(await (await fetch(url)).text())?.[1] ?? "", "correct horse 2");
  const cookie2 = (fresh?.headers.get("set-cookie") ?? "").split(";")[0];
  const pngNow = `${url}/v/${d2j.version}/b/0.png`;
  const okBefore = (await fetch(pngNow, { headers: { cookie: cookie2 } })).status;
  const stop = await call("/api/share/stop", { file });
  const gone = await Promise.all([fetch(url, { headers: { cookie: cookie2 } }), fetch(`${url}/data`, { headers: { cookie: cookie2 } }), fetch(pngNow, { headers: { cookie: cookie2 } }), fetch(pngUrl)].map((p) => p.then((r) => r.status)));
  line(stop.status === 200 && okBefore === 200 && gone.every((x) => x === 404), `stop sharing: page, data and a picture that loaded a moment ago are 404 (stop ${stop.status}, before ${okBefore}, after ${gone.join(", ")})`);
  line(!(await call(`/api/share?file=${encodeURIComponent(file)}`)).j.shared, "and the file reads not shared");
  line((await guestThreads()).length === 3 + ok, `the app keeps the ${3 + ok} guest threads after the link is gone`);

  const all = (fs.readdirSync(tmp, { recursive: true }) as string[]).map((f) => path.join(tmp, f)).filter((f) => !f.includes(`${path.sep}wrangler${path.sep}`) && !f.endsWith("secrets.json") && fs.statSync(f).isFile() && fs.statSync(f).size < 5_000_000);
  line(!all.some((f) => { const t = fs.readFileSync(f, "latin1"); return t.includes(ownerToken) || t.includes("correct horse") || t.includes(shellSecret); }), `no token, password or shell secret in the ${all.length} files Canvas wrote`);
  line(!s.log.join("").includes(ownerToken) && !s.log.join("").includes(shellSecret), "nor in the server's log");
}

const browsersBefore = new Set(pgrep("--headless"));
try {
  await main();
} catch (e) {
  console.log(`FAIL ${(e as Error).stack ?? e}`);
  failed++;
} finally {
  try { await mcp?.close(); } catch { /* closed */ }
  await chrome?.stop().catch(() => {});
  shellAbort?.abort();
  await server?.stop().catch(() => {});
  stopWrangler();
  await sleep(1500);
  if (wrangler && wrangler.exitCode === null) { try { process.kill(-wrangler.pid!, "SIGKILL"); } catch { /* gone */ } }
  await sleep(300);
  const group = wrangler?.pid ? (() => { try { return execFileSync("pgrep", ["-g", String(wrangler!.pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean); } catch { return []; } })() : [];
  const browsers = pgrep("--headless").filter((pid) => !browsersBefore.has(pid));
  const left = [...group, ...browsers, ...pgrep(tmp), ...(server && server.proc.exitCode === null ? [String(server.proc.pid)] : [])];
  if (!line(left.length === 0, `no wrangler, workerd, server or browser left running (${left.length})`)) for (const pid of left) { try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);

// The page recovers when WebKit's GPU process ends (apps/macos/Tests/GpuProcessLossOffscreen.swift). Real WebKit in a
// window off screen, on a scratch server: no app, no pointer. Run: node qa/gpu-loss-e2e.ts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, startServer } from "./lib.ts";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-gpu-loss-")));
const mac = path.join(ROOT, "apps/macos"), bin = path.join(dir, "gpu-loss");
let server: Awaited<ReturnType<typeof startServer>> | undefined;
try {
  const file = path.join(dir, "learn.canvas");
  fs.cpSync(path.join(ROOT, "demos/learn.canvas"), file, { recursive: true });
  execFileSync("swiftc", ["-parse-as-library", path.join(mac, "QAWebView.swift"), path.join(mac, "Tests/GpuProcessLossOffscreen.swift"), "-o", bin], { stdio: "inherit" });
  server = await startServer(dir);
  execFileSync(bin, [`${server.base}/?file=${encodeURIComponent(file)}&shell=native`], { stdio: "inherit", timeout: 60_000 });
} catch (e) {
  console.error("FAIL " + (e as Error).message);
  process.exitCode = 1;
} finally {
  await server?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

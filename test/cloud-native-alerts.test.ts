import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const cloud = fs.readFileSync("apps/macos/CloudSettings.swift", "utf8");
const prompts = fs.readFileSync("apps/macos/CloudPicker.swift", "utf8");
const qa = fs.readFileSync("apps/macos/QA.swift", "utf8");

test("Cloud confirmations leave the bridge free while awaiting a response", () => {
  assert.doesNotMatch(cloud, /\.runModal\(/, "Cloud confirmations must not enter a blocking modal loop");
  assert.match(cloud, /await CloudAlert\.response\(/);
  assert.match(cloud, /await CloudAlert\.response\(a, on: parent\)/);
  assert.match(prompts, /alert\.beginSheetModal\(for: parent\)/);
  assert.match(prompts, /await withCheckedContinuation/);
});

test("sharing reads the file's comment metadata off the main actor", () => {
  const share = cloud.slice(cloud.indexOf("func shareOpenFile("), cloud.indexOf("nonisolated static func get("));
  assert.match(share, /Task\.detached\s*\{[^}]*Data\(contentsOf:/s);
});

test("modal keys and captures use the alert window directly", () => {
  assert.match(qa, /QAAlert\.press\(.*in: w\)/, "modal Return and Escape bypass the app event queue");
  assert.match(qa, /QAAlert\.capture\(w\)/, "alert capture draws the view even for a background window");
});

test("QA reset cancels any Cloud sheet before resetting Settings", () => {
  const reset = qa.slice(qa.indexOf('case "qa.reset":'), qa.indexOf('case "qa.idle":'));
  const cancel = reset.indexOf("parent.endSheet(sheet, returnCode: .cancel)");
  assert.ok(cancel >= 0 && cancel < reset.indexOf("SettingsWindow.shared.resetForQA()"));
});

test("the Cloud filter marks the full field and the remaining count is marked text", () => {
  assert.match(cloud, /accessibilityLabel\("Filter Clouds"\)\s*\}\s*\.frame\(maxWidth: \.infinity\)\s*\.qaID\("cloud-filter", label: "Filter Clouds"\)/,
    "mark the full, expanding field instead of relying on the TextField's SwiftUI background");
  assert.match(cloud, /\.qaText\(more\)/);
});

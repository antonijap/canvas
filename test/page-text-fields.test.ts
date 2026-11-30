import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const fields = {
  "comments.js": ["ta"],
  "spark.js": ["field"],
  "autolayout.js": ["inp"],
  "widget-kinds.js": ["addInput", "input"],
  "find-replace.js": ["qIn", "repIn"],
  "variations.js": ["ta"],
  "timeline.js": ["input"],
  "link.js": ["ta"],
  "text-edit.js": ["ta"],
};

test("page text editors use the same AutoFill and writing suggestion settings", async () => {
  for (const [file, names] of Object.entries(fields)) {
    const source = fs.readFileSync(new URL("../src/page/" + file, import.meta.url), "utf8");
    for (const name of names) assert.ok(source.includes(`disableTextSuggestions(${name})`), `${file}: ${name}`);
  }
  // @ts-expect-error The page serves this JavaScript module directly.
  const { disableTextSuggestions } = await import("../src/page/text-suggestions.js");
  const attributes = new Map<string, string>();
  disableTextSuggestions({ setAttribute: (name: string, value: string) => attributes.set(name, value) });
  assert.deepEqual(Object.fromEntries(attributes), {
    autocomplete: "off", autocorrect: "off", autocapitalize: "off", writingsuggestions: "false",
  });
});

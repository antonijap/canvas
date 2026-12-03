import { createHash } from "node:crypto";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

/** The owner token the tests bootstrap with; its hash stands in for the installer's OWNER_BOOTSTRAP_HASH secret. */
export const OWNER_TOKEN = "ccd_00000000000000aa." + "A".repeat(43);

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    remoteBindings: false,
    miniflare: {
      bindings: {
        PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
        COOKIE_KEY: "test-cookie-key-0123456789abcdef0123456789",
        OWNER_BOOTSTRAP_HASH: createHash("sha256").update(OWNER_TOKEN).digest("hex"),
        OWNER_TOKEN,
      },
      modulesRules: [{ type: "Text", include: ["**/*.client.js", "**/*.css"] }],
      // Any unexpected outbound request fails instead of using the network.
      outboundService: () => new Response("Network disabled in tests", { status: 503 }),
    },
  })],
  // The share package's unit tests run against Team and Room fakes under test/share.vitest.config.ts.
  test: {
    fileParallelism: false, testTimeout: 30_000,
    exclude: ["**/node_modules/**", "test/share-owner.test.ts", "test/share-public.test.ts", "test/share-guest.test.ts", "test/pbkdf2-bench.test.ts"],
  },
});

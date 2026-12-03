// The share package's tests (share-owner, share-public, share-guest, pbkdf2-bench) run against test/share-worker.ts:
// the real Share DO with Team and Room fakes, so they can fail a call or lose an answer on purpose.
// Run: pnpm exec vitest run -c test/share.vitest.config.ts
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

const rate = (limit: number, id: number) => ({ namespace_id: String(id), simple: { limit, period: 60 as const } });

export default defineConfig({
  plugins: [cloudflareTest({
    main: "./test/share-worker.ts",
    remoteBindings: false,
    miniflare: {
      compatibilityDate: "2026-08-22",
      modulesRules: [{ type: "Text", include: ["**/*.client.js", "**/*.css"] }],
      durableObjects: {
        SHARE: { className: "Share", useSQLite: true },
        TEAM: { className: "FakeTeam", useSQLite: true },
        ROOM: { className: "FakeRoom", useSQLite: true },
      },
      ratelimits: { RL_AUTH: rate(30, 1001), RL_VIEW: rate(300, 1002), RL_COMMENT: rate(6, 1003), RL_UNLOCK: rate(5, 1004) },
      bindings: {
        PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
        COOKIE_KEY: "test-cookie-key-0123456789abcdef0123456789ab",
        OWNER_BOOTSTRAP_HASH: "0".repeat(64),
        INSTALL_ID: "00000000-0000-4000-8000-000000000000",
        PLAN: "free",
        SERVER_VERSION: "0.0.0-test",
      },
      // Any unexpected outbound request fails instead of using the network.
      outboundService: () => new Response("Network disabled in tests", { status: 503 }),
    },
  })],
  test: {
    fileParallelism: false, testTimeout: 30_000,
    include: ["test/share-owner.test.ts", "test/share-public.test.ts", "test/share-guest.test.ts", "test/pbkdf2-bench.test.ts"],
  },
});

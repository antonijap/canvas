# Canvas Cloud on Cloudflare

This Worker is a team's Canvas Cloud, running in the team's own Cloudflare account. It runs the same portable core (`cloud/core`) as the Cloud a Mac hosts, and it speaks the same HTTP and WebSocket API. Canvas installs it from the app with the team owner's API token. Canvas hosts nothing.

## Objects

- `Team` (one, named `team`): people, devices, invites, the file index, storage grants, the share index, the day's public request budget and the uninstall lock.
- `Room` (one per file id, and one per comment document as `doc:<id>`): the file's boards, uploads, snapshots, comments, votes and sockets. Objects live in SQLite rows, chunked at 1.5 MB.
- `Share` (one per share link, code in `src/share/`): the published version, its PNGs and layer map, passwords and guest comments.

All three are SQLite Durable Objects, created by the `cf1` migration in `wrangler.jsonc`. Sockets hibernate. Each object runs its timed work (snapshots, garbage collection, upload expiry, grant settling, revocation pushes) from one alarm.

## Auth

Every `/v1` route except `/v1/info` needs a bearer token. The route table is `ROUTE_AUTH` in `../../protocol-share.ts`.

- `POST /v1/bootstrap` takes the owner token whose SHA-256 is `OWNER_BOOTSTRAP_HASH`. It works once. `OWNER_RESET` (JSON `{gen, hash}`) repairs a lost owner, and the old owner devices stop working.
- `POST /v1/join` takes a `ccj_` invite code (single use, 48 hours) and the new device token.
- Every other route takes a `ccd_` device token. Every refusal is the same `401 unauthenticated`. Too many tries answer `429`.
- `/v1/admin/*` is for the owner: people, invites, removal and the uninstall lock. A lock revokes every share link and refuses every token from then on.
- A browser `Origin` or `Sec-Fetch-Site` on a `/v1` route answers `403`. Public share pages (`/s/*`, `/_s/*`) need no bearer.

## Limits

`CF_LIMITS` in `../../protocol-share.ts` holds the defaults for the free and paid plans. The `CAPS` binding (JSON) can only tighten them. Past a cap a write fails whole: `413 quota_asset` or `quota_file` for sizes, `409 quota` for counts.

Cloudflare's own limits still apply. Check the account's current [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## Backups

Durable Object storage keeps 30 days of point-in-time recovery. Canvas does not keep a second copy. A team that needs one exports its files from the app.

## Build and checks

```sh
pnpm build       # dist/worker.json: the bundle the installer uploads
pnpm typecheck
pnpm test        # the Worker tests, then the share tests
```

`pnpm build` runs `wrangler deploy --dry-run` (nothing is deployed) and fails when the bundle imports `node:`. Tests run in real workerd through `@cloudflare/vitest-pool-workers`, with SQLite and hibernating sockets. Outbound requests fail. No account or network is needed.

The compatibility date is `2026-08-22`, the newest the installed workerd supports. Change it only with a runtime upgrade, and run the tests again.

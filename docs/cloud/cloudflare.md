# Put a Cloud on your own Cloudflare account

A Cloud on Cloudflare keeps a team's comments and files in sync from a small program (a Worker) that Canvas installs in **your** Cloudflare account. Your Mac does not need to stay open, and you can share a file as a link anyone can open in a browser. Canvas pays nothing and runs nothing: Cloudflare hosts it, in your account, under your billing.

## Connect

1. In Home, click **+** next to **Clouds**, choose **Cloudflare**.
2. Click **Connect Cloudflare**. Cloudflare's own sign-in page opens in your browser. Sign in if you need to, check the account, and click **Allow**. Then come back to Canvas.
3. Pick the account. Canvas shows the plan: Free, Paid, or unknown. If the account has no `workers.dev` name yet, choose one.
4. Click **Install** and allow it in the dialog. Canvas uploads the Worker, turns on its `workers.dev` address (previews off, logs off), and makes this Mac the Cloud's owner. If it stops halfway, click Install again: it picks up where it stopped.

While Canvas waits for your browser you can click **Open the page again** or **Cancel**. If you close the page or click Deny, Canvas says so and you can connect again. The page waits 2 minutes for you.

### How the sign-in works

Canvas runs Cloudflare's own open-source command line tool, `wrangler`, which ships inside Canvas.app, and uses its sign-in (OAuth with PKCE, on Cloudflare's consent page). Canvas does not see your Cloudflare password.

- wrangler runs with a private, temporary folder in Canvas's own data, so a wrangler login you have yourself (in `~/.wrangler` or `~/Library/Preferences/.wrangler`) is never read or changed.
- When you click Allow, Canvas moves the sign-in (an access token, a refresh token and when it runs out) into your Mac's Keychain and deletes wrangler's file and folder. It is used only to talk to `api.cloudflare.com`.
- The access token is short-lived. Before Update or Remove from Cloudflare, Canvas renews it through wrangler when it runs out within 5 minutes. If Cloudflare refuses the renewal, Canvas asks you to connect again.

### What Canvas asks Cloudflare for

| Permission (wrangler's name) | Why |
|---|---|
| `account:read`, `user:read` | List your accounts and check the sign-in |
| `workers:write`, `workers_scripts:write` | Install, update and remove the Worker and its `workers.dev` address |
| `zone:read`, `workers_routes:write` | Optional custom domain: find your domain's zone and attach `share.example.com` to the Worker |
| `challenge-widgets.write` | A bot check (Turnstile) on guest comments. If it is not granted, Canvas installs without it and the app-side caps still apply |
| `offline_access` | Renew the sign-in without asking you again |

The sign-in cannot read billing, so a Cloud connected this way shows the plan as unknown and Canvas uses the Paid wording. For a guaranteed $0, use a Free account.

### Use an API token instead

Under **Use an API token instead** the older way stays: click **Create a token on Cloudflare** (the page opens with the permissions filled in), create it, copy it and paste it into Canvas. Canvas keeps it in the Keychain.

| Permission | Why | Needed |
|---|---|---|
| Workers Scripts: Edit | Install, update and remove the Worker | yes |
| Turnstile: Edit | A bot check on guest comments | no |
| Billing: Read | Show whether the account is Free or Paid | no |

After the install the sign-in or token is only needed for Update and Remove from Cloudflare; editing and sharing never use it.

## Free or Paid

- **Free.** Workers, Durable Objects and the rate limits are hard-limited and cannot bill you. When a daily quota is used up, the Cloud pauses until 00:00 UTC and Canvas shows it as down. Full storage stays full until you remove files.
- **Paid.** Canvas sets the same caps, but Cloudflare bills usage past what your plan includes: refused invocations, Durable Object duration, SQL rows and storage can still cost money, and a flood of visits to a link counts as requests. Cloudflare's account-wide spending limit does not cover everything. You must tick "I understand" to install. For a guaranteed $0, connect a Free account.
- **Unknown.** Treated as Paid.

Canvas rechecks the plan before every install and update.

## Invite people

Open the Cloud's settings, type a name or email, click **Copy Invite** and send the link (it works once, for 48 hours). Their Canvas shows the `workers.dev` address it connects to. **Remove** takes their Macs out at once.

## Share a link

Open a file in the Cloud and click **Share** in the top bar.

- **Anyone with the link** or **Link + password** (typed in the app, kept in the Keychain). Optional: **Allow comments**, and **Expires** (7 days, 30 days or never).
- Canvas draws the boards of the current page as pictures and uploads them. The page shows them with zoom and pan; hidden layers are not in them.
- The link keeps itself current: about 25 seconds after the file's last edit (in the app, by an agent or by a teammate), the Mac that shared it publishes a new version at the same address, with the same boards, access and comments, and guest comments stay on their layers. A link of a whole page picks up new boards on that page; a link of hand-picked boards keeps exactly those. Open viewers switch to the new version within a minute and show when it last updated. If an update fails, the Share popover says why. **Update link** publishes a new version at once. **Stop sharing** ends the link at once; the pictures are deleted. Cloudflare keeps point-in-time copies of Durable Object data for up to 30 days.
- Every publish, update, widening of access and password change asks you to Allow in the app. An agent (MCP) can ask, never allow.
- Settings > Cloud > **Agents can move and share files without asking** (off by default) lets agents install, publish and change links with no dialog; Canvas shows a notice each time. Only you can turn it on in Settings: no tool, route or file write can. Removing a Cloud and changing people still ask. A password is still typed by you in the app.
- Visitors comment by choosing a layer and typing a name. Their comments appear in Canvas with a **Guest** chip, as unread. Agents see them marked untrusted, without the text unless asked.
- A visitor can drag their own pin onto another layer while the tab is open; the move shows in Canvas at once. Only the tab that posted a comment can move it. In Canvas, the author or the Cloud owner drags a pin onto a layer or onto empty canvas, and the visitor's page follows within 15 seconds (a pin off the link's layers hides there). Agents use `move_comment`.

## Custom domain

Share links use the Cloud's `workers.dev` address unless you set your own domain. Add the domain to the same Cloudflare account first and wait until Cloudflare shows it as **Active**. Then type a name like `share.example.com` under **Custom domain** in the Cloud's settings and click **Use**.

Canvas attaches the name to the Worker as a Workers Custom Domain (Cloudflare creates the DNS record and the certificate), adds it to the Turnstile widget, and new and updated share links use it. It never changes other records on the domain, and it refuses a name that already has a DNS record. **Remove** detaches it; links go back to `workers.dev`. Agents use the `set_cloud_domain` tool.

## Usage

The Cloud's settings show the Cloudflare account's usage against the plan: Workers requests, CPU time (Paid), Durable Object requests, duration, rows read and written, and stored data, with this Cloud's share under each. On Workers Paid it counts this calendar month (UTC) against the included amounts; on Workers Free it counts today against the daily limits, which reset at 00:00 UTC. Canvas tells Paid from Free by the account's entitlements; when it cannot tell, it compares against Free's smaller limits.

At 80% and at 95% of any amount Canvas shows a notice, once per level per month (per day on Free). Canvas asks Cloudflare at most once an hour per Cloud, with the sign-in it already has (GraphQL Analytics; `account:read` covers it). An API token needs **Account Analytics: Read**. Agents use `cloud_usage`.

## Update

Settings > the Cloud > **Update** uploads the newer Worker Canvas ships, keeping your secrets. Canvas first checks that Cloudflare still holds the Worker it installed. If you changed it in the dashboard, Canvas says "This Worker was changed outside Canvas" and does nothing.

## Remove from Cloudflare

Settings > the Cloud > **Remove from Cloudflare**, then Allow. Canvas locks the Worker, deletes it (and its data) from your account, deletes the Turnstile widget if it made one, and removes its Keychain items. If Cloudflare refuses a step, Canvas shows its reason and keeps the step so you can retry.

## Repair owner

If this Mac lost its owner token, **Repair owner** makes a new one and permanently retires the old owner devices.

## What stays on your account

The Worker `canvas-cloud-xxxxxx` and its Durable Object data, the `workers.dev` name, and optionally a Turnstile widget. Nothing goes to Canvas's authors.

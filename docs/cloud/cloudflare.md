# Put a Cloud on your own Cloudflare account

A Cloud on Cloudflare keeps a team's comments and files in sync from a small program (a Worker) that Canvas installs in **your** Cloudflare account. Your Mac does not need to stay open, and you can share a file as a link anyone can open in a browser. Canvas pays nothing and runs nothing: Cloudflare hosts it, in your account, under your billing.

## Connect

1. In Home, click **+** next to **Clouds**, choose **Cloudflare**.
2. Click **Create a token on Cloudflare**. The page opens with the permissions filled in. Create the token and copy it.
3. Paste it into Canvas. Canvas keeps it in your Mac's Keychain and uses it only to talk to `api.cloudflare.com`.
4. Pick the account. Canvas shows the plan: Free, Paid, or unknown. If the account has no `workers.dev` name yet, choose one.
5. Click **Install** and allow it in the dialog. Canvas uploads the Worker, turns on its `workers.dev` address (previews off, logs off), and makes this Mac the Cloud's owner. If it stops halfway, click Install again: it picks up where it stopped.

### What the token can do

| Permission | Why | Needed |
|---|---|---|
| Workers Scripts: Edit | Install, update and remove the Worker | yes |
| Turnstile: Edit | A bot check on guest comments | no |
| Billing: Read | Show whether the account is Free or Paid | no |

Without Billing Read, Canvas cannot tell the plan and shows the Paid wording. After the install the token is only needed for Update and Remove from Cloudflare; editing and sharing never use it. You can delete it from the Keychain and paste a new one later.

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
- **Update link** publishes a new version at the same address. **Stop sharing** ends the link at once; the pictures are deleted. Cloudflare keeps point-in-time copies of Durable Object data for up to 30 days.
- Every publish, update, widening of access and password change asks you to Allow in the app. An agent (MCP) can ask, never allow.
- Visitors comment by choosing a layer and typing a name. Their comments appear in Canvas with a **Guest** chip, as unread. Agents see them marked untrusted, without the text unless asked.

## Update

Settings > the Cloud > **Update** uploads the newer Worker Canvas ships, keeping your secrets. Canvas first checks that Cloudflare still holds the Worker it installed. If you changed it in the dashboard, Canvas says "This Worker was changed outside Canvas" and does nothing.

## Remove from Cloudflare

Settings > the Cloud > **Remove from Cloudflare**, then Allow. Canvas locks the Worker, deletes it (and its data) from your account, deletes the Turnstile widget if it made one, and removes its Keychain items. If Cloudflare refuses a step, Canvas shows its reason and keeps the step so you can retry.

## Repair owner

If this Mac lost its owner token, **Repair owner** makes a new one and permanently retires the old owner devices.

## What stays on your account

The Worker `canvas-cloud-xxxxxx` and its Durable Object data, the `workers.dev` name, and optionally a Turnstile widget. Nothing goes to Canvas's authors.

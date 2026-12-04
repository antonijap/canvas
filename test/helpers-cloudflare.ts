// A fake Cloudflare account and a fake Worker behind one fetch, for the installer and share tests. Shapes follow the
// parts of the REST API src/cloudflare-api.ts uses. Nothing here talks to the network.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const API_TOKEN = "cfut_" + "Zq9".repeat(12);
/** An access token from Connect Cloudflare (wrangler's OAuth login). Cloudflare refuses it at /user/tokens/verify. */
export const OAUTH_TOKEN = "oauthAccess." + "Kp7".repeat(14);

export const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A packaged bundle in a folder: worker.json plus its modules, with real checksums. */
export function fakeBundle(dir: string, version = "1.0.0") {
  const modules = [
    { name: "index.js", type: "esm" as const, body: "export default { fetch() { return new Response('ok'); } };" },
    { name: "viewer.client.js", type: "text" as const, body: "console.log('viewer');" },
  ];
  fs.mkdirSync(dir, { recursive: true });
  for (const m of modules) fs.writeFileSync(path.join(dir, m.name), m.body);
  fs.writeFileSync(path.join(dir, "worker.json"), JSON.stringify({ version, compatibility_date: "2026-08-22", main_module: "index.js", modules: modules.map((m) => ({ name: m.name, type: m.type, sha256: sha(m.body) })) }));
  return { dir, modules };
}

export interface Upload { name: string; metadata: any; modules: string[]; at: number }
const ok = (result: unknown, extra: object = {}) => new Response(JSON.stringify({ success: true, errors: [], messages: [], result, ...extra }), { headers: { "content-type": "application/json" } });
const fail = (status: number, message: string, code = 10000) => new Response(JSON.stringify({ success: false, errors: [{ code, message }], result: null }), { status, headers: { "content-type": "application/json" } });

export class FakeCloudflare {
  log: string[] = [];
  seq = 0;
  /** Everything fetch was asked for: method, url, authorization header. */
  calls: { method: string; url: string; auth: string }[] = [];
  accounts = [{ id: ACCOUNT, name: "Studio" }];
  subscriptions: unknown = [];
  subdomain: string | null = "studio";
  canDeploy = true;
  canTurnstile = true;
  scripts = new Map<string, { id: string; etag: string; tag: string; bindings: any[]; secrets: Record<string, string>; deployment: string }>();
  uploads: Upload[] = [];
  widgets = new Set<string>();
  /** Turnstile widget domains, by sitekey. */
  widgetDomains = new Map<string, string[]>();
  /** Zones in the account: name to status ("active", "pending"). */
  zones = new Map<string, string>();
  /** Workers Custom Domains: hostname to { id, service, zone }. */
  domains = new Map<string, { id: string; service: string; zone: string }>();
  /** Hostnames that already have a DNS record of their own. */
  dnsTaken = new Set<string>();
  existsOnce = new Set<string>();
  /** GET /accounts/:a/entitlements, or 403. */
  entitlements: unknown = 403;
  /** Durable Object namespaces: { id, script }. */
  namespaces: { id: string; script: string }[] = [];
  /** The GraphQL answer's account groups (w, d, p, s, k), or a refusal. */
  analytics: any = { w: [], d: [], p: [], s: [], k: [] };
  analyticsDenied = false;
  /** Failures to inject: key "METHOD /path-regex" to a response factory. */
  failNext: { match: RegExp; res: () => Response; times: number }[] = [];
  /** Worker state. */
  bootstrapped: { hash: string; device?: unknown } | null = null;
  workerDown = 0;
  keychainAtUpload: boolean | null = null;
  hasKeychain: () => boolean = () => false;
  locked = false;
  /** The lock route answers 503. */
  lockDown = false;

  private bump(s: { etag: string; deployment: string }) { s.etag = "etag" + ++this.seq; s.deployment = "dep" + this.seq; }

  fetch = async (input: any, init: any = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = String(init.method ?? "GET").toUpperCase();
    const auth = String(Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])).authorization ?? "");
    this.calls.push({ method, url: String(input), auth });
    const key = `${method} ${url.pathname}`;
    for (const f of this.failNext) if (f.times > 0 && f.match.test(key)) { f.times--; return f.res(); }
    if (url.host === "api.cloudflare.com") return await this.api(method, url, init, auth);
    return this.worker(method, url, init, auth);
  };

  private async api(method: string, url: URL, init: any, auth: string): Promise<Response> {
    const oauth = auth === `Bearer ${OAUTH_TOKEN}`;
    if (auth !== `Bearer ${API_TOKEN}` && !oauth) return fail(403, "Invalid token", 9109);
    const p = url.pathname.replace(/^\/client\/v4/, "");
    const m = (re: RegExp) => re.exec(p);
    this.log.push(`${method} ${p}`);
    if (p === "/user/tokens/verify") return oauth ? fail(401, "Invalid API Token", 1000) : ok({ status: "active" });
    if (p === "/memberships") return this.signedOut ? fail(401, "Authentication error", 10000) : ok(this.accounts.map((a) => ({ id: "m-" + a.id, status: "accepted", account: a })));
    if (p === "/accounts") return ok(this.accounts);
    if (p === "/graphql" && method === "POST") {
      if (this.analyticsDenied) return new Response(JSON.stringify({ data: null, errors: [{ message: "not authorized for that account", extensions: { code: "authz" } }] }), { headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ data: { viewer: { accounts: [this.analytics] } }, errors: null }), { headers: { "content-type": "application/json" } });
    }
    if (p === "/zones" && method === "GET") {
      const name = url.searchParams.get("name") ?? "";
      return ok(this.zones.has(name) ? [{ id: "zone-" + name, name, status: this.zones.get(name), account: { id: url.searchParams.get("account.id") } }] : []);
    }
    let r: RegExpExecArray | null;
    if ((r = m(/^\/accounts\/(\w+)\/(.*)$/))) {
      const rest = r[2];
      if (rest === "workers/scripts" && method === "GET") {
        if (!this.canDeploy) return fail(403, "Authentication error", 10000);
        return ok([...this.scripts.values()].map((s) => ({ id: s.id, etag: s.etag, migration_tag: s.tag })));
      }
      if (rest === "entitlements") return this.entitlements === 403 ? fail(403, "Authentication error", 10000) : ok(this.entitlements);
      if (rest === "workers/durable_objects/namespaces") return ok(this.namespaces);
      if (rest === "subscriptions") return this.subscriptions === 403 ? fail(403, "forbidden") : ok(this.subscriptions);
      if (rest.startsWith("challenges/widgets")) {
        if (!this.canTurnstile) return fail(403, "no turnstile");
        if (method === "POST") { const sitekey = "0x4AAA" + ++this.seq; this.widgets.add(sitekey); return ok({ sitekey, secret: "tsecret" + this.seq }); }
        if (method === "DELETE") { this.widgets.delete(decodeURIComponent(rest.split("/").pop()!)); return ok({}); }
        if (method === "PUT") {
          const key = decodeURIComponent(rest.split("/").pop()!), b = JSON.parse(init.body);
          if (!b.name || !b.mode || !Array.isArray(b.domains)) return fail(400, "name, mode and domains are required");
          this.widgetDomains.set(key, b.domains);
          return ok({ sitekey: key, domains: b.domains });
        }
        return ok([]);
      }
      if (rest === "workers/domains" && method === "PUT") {
        const b = JSON.parse(init.body);
        if (b.environment !== "production" || !b.service || !b.zone_id || !b.hostname) return fail(400, "hostname, service, zone_id and environment are required");
        if (this.dnsTaken.has(b.hostname) && !b.override_existing_dns_record) return fail(409, "Hostname already has externally managed DNS records", 100117);
        const d = { id: "dom-" + ++this.seq, service: b.service, zone: b.zone_id };
        this.domains.set(b.hostname, d);
        return ok({ ...d, hostname: b.hostname });
      }
      if (rest.startsWith("workers/domains/") && method === "DELETE") {
        const id = decodeURIComponent(rest.split("/").pop()!);
        for (const [h, d] of this.domains) if (d.id === id) this.domains.delete(h);
        return ok({});
      }
      if (rest === "workers/subdomain") {
        if (method === "PUT") { this.subdomain = JSON.parse(init.body).subdomain; return ok({ subdomain: this.subdomain }); }
        return this.subdomain ? ok({ subdomain: this.subdomain }) : fail(404, "no subdomain", 10007);
      }
      const s = /^workers\/scripts\/([^/]+)(?:\/(.*))?$/.exec(rest);
      if (s) {
        const name = decodeURIComponent(s[1]);
        const sub = s[2];
        const script = this.scripts.get(name);
        if (!sub && method === "GET") return this.existsOnce.delete(name) || script ? ok("script") : fail(404, "not found", 10007);
        if (!sub && method === "PUT") return await this.upload(name, init.body);
        if (!sub && method === "DELETE") {
          if (!script) return fail(404, "not found", 10007);
          if (this.refuseDelete) return fail(400, this.refuseDelete, 10064);
          this.scripts.delete(name);
          return ok({});
        }
        if (!script) return fail(404, "not found", 10007);
        if (sub === "settings") return ok({ bindings: script.bindings });
        if (sub === "deployments") return ok({ deployments: [{ id: script.deployment, versions: [{ version_id: "v-" + script.deployment }] }] });
        if (sub === "subdomain") return ok({ enabled: true });
        if (sub?.startsWith("secrets/") && method === "DELETE") { delete script.secrets[decodeURIComponent(sub.slice(8))]; this.bump(script); return ok({}); }
        if (sub === "secrets" && method === "PUT") {
          const b = JSON.parse(init.body);
          script.secrets[b.name] = b.text;
          this.bump(script);
          return ok({ name: b.name });
        }
      }
    }
    return fail(404, `unhandled ${method} ${p}`);
  }
  refuseDelete: string | null = null;
  /** The OAuth sign-in was revoked: /memberships answers 401. */
  signedOut = false;

  private async upload(name: string, form: FormData): Promise<Response> {
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
    const modules = [...form.keys()].filter((k) => k !== "metadata");
    this.uploads.push({ name, metadata, modules, at: this.seq });
    this.keychainAtUpload = this.hasKeychain();
    const prev = this.scripts.get(name);
    const secrets: Record<string, string> = {};
    for (const b of metadata.bindings) if (b.type === "secret_text") secrets[b.name] = b.text;
    if (metadata.keep_bindings?.includes("secret_text") && prev) Object.assign(secrets, prev.secrets, secrets);
    const bindings = metadata.bindings.filter((b: any) => b.type !== "secret_text");
    const s = { id: name, etag: "", tag: metadata.migrations?.new_tag ?? prev?.tag ?? "", bindings, secrets, deployment: "" };
    this.bump(s);
    this.scripts.set(name, s);
    return ok({ id: name, etag: s.etag, migration_tag: s.tag });
  }

  /** The Worker's own routes. */
  private worker(method: string, url: URL, init: any, auth: string): Response {
    if (this.workerDown > 0) { this.workerDown--; throw new TypeError("fetch failed"); }
    const script = [...this.scripts.values()].find((s) => url.host.startsWith(s.id + "."));
    if (!script) return new Response("no such worker", { status: 404 });
    const installId = script.bindings.find((b) => b.name === "INSTALL_ID")?.text;
    this.log.push(`WORKER ${method} ${url.pathname}`);
    if (url.pathname === "/v1/info") return new Response(JSON.stringify({ protocol: 1, server: "1.0.0", hostId: installId }), { headers: { "content-type": "application/json" } });
    const token = auth.replace(/^Bearer /, "");
    if (url.pathname === "/v1/bootstrap" && method === "POST") {
      const reset = script.secrets.OWNER_RESET ? JSON.parse(script.secrets.OWNER_RESET) : null;
      const hash = sha(token);
      const want = reset ? reset.hash : script.secrets.OWNER_BOOTSTRAP_HASH;
      if (hash !== want) return new Response(JSON.stringify({ code: "unauthenticated" }), { status: 401, headers: { "content-type": "application/json" } });
      this.bootstrapped = { hash, device: JSON.parse(init.body) };
      return new Response(JSON.stringify({ id: "p1", role: "owner", hostId: installId }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/v1/admin/lock" && method === "POST") {
      // As the Worker does: any POST without a JSON content type is refused before its handler.
      const type = String(Object.entries(init.headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "");
      if (!type.startsWith("application/json")) return new Response(JSON.stringify({ code: "invalid" }), { status: 415, headers: { "content-type": "application/json" } });
      if (this.lockDown) return new Response("{}", { status: 503 });
      this.locked = true;
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }
}

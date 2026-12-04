// A small client for the parts of Cloudflare's REST API the installer uses (src/cloudflare-install.ts). The person's
// sign-in (an OAuth access token from Connect Cloudflare) or API token is read from the Keychain for one operation and held in this object only while it runs; it is never logged,
// never put in an error message and never sent anywhere but api.cloudflare.com. Every call refuses redirects and times
// out after 30 s. `fetch` is injectable so tests run against a fake account.

import type { CfPlan, WorkerBundleManifest } from "../cloud/protocol-share.ts";
import { planFromEntitlements } from "./cloudflare-usage.ts";

export const API_BASE = "https://api.cloudflare.com/client/v4";

/** A refusal from Cloudflare: its own words (never the token), the HTTP status and Cloudflare's error codes. */
export class CfError extends Error {
  status: number;
  codes: number[];
  constructor(status: number, message: string, codes: number[] = []) {
    super(message);
    this.status = status;
    this.codes = codes;
  }
}

type Json = Record<string, any>;
export type CfFetch = typeof fetch;

export interface CfAccount { id: string; name: string }
export interface ScriptIdentity {
  scriptId: string;
  scriptTag: string;
  etag: string;
  deploymentId: string;
  versionId: string;
  /** The INSTALL_ID plain-text binding. */
  installId: string;
}

const ENC = encodeURIComponent;

export class CfApi {
  private token: string;
  private f: CfFetch;
  constructor(token: string, f: CfFetch = fetch) { this.token = token; this.f = f; }

  /** One call. `body` is JSON, or FormData for a script upload. Throws CfError for a refusal, a non-JSON answer or a network failure. */
  async call<T = any>(method: string, path: string, body?: unknown, opts: { allow?: number[] } = {}): Promise<{ status: number; result: T; info?: Json }> {
    let res: Response;
    const form = typeof FormData !== "undefined" && body instanceof FormData;
    try {
      res = await this.f(API_BASE + path, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined && !form ? { "content-type": "application/json" } : {}) },
        body: body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new CfError(0, `Cloudflare did not answer (${(e as Error).name === "TimeoutError" ? "timed out" : "network error"})`);
    }
    const text = await res.text();
    let j: Json | null = null;
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (opts.allow?.includes(res.status)) return { status: res.status, result: (j?.result ?? null) as T, info: j?.result_info };
    if (!res.ok || (j && j.success === false)) {
      const errors: { code?: number; message?: string }[] = Array.isArray(j?.errors) ? j!.errors : [];
      const msg = errors.map((e) => e.message).filter(Boolean).join("; ") || `Cloudflare answered ${res.status}`;
      throw new CfError(res.status, msg.slice(0, 300), errors.map((e) => Number(e.code)).filter(Number.isFinite));
    }
    if (!j) throw new CfError(res.status, "Cloudflare sent an answer Canvas could not read");
    return { status: res.status, result: j.result as T, info: j.result_info };
  }

  /** Is the token alive? A user token verifies at /user/tokens/verify, an account token at its account's route. */
  async verify(): Promise<boolean> {
    try {
      const r = await this.call("GET", "/user/tokens/verify");
      return r.result?.status === "active";
    } catch (e) {
      if (!(e instanceof CfError) || e.status === 0 || e.status >= 500) throw e;
    }
    // Account-owned tokens: ask each account the token can see.
    for (const a of await this.accounts()) {
      try {
        const r = await this.call("GET", `/accounts/${ENC(a.id)}/tokens/verify`);
        if (r.result?.status === "active") return true;
      } catch (e) { if (!(e instanceof CfError) || e.status === 0) throw e; }
    }
    return false;
  }

  /** Is an OAuth sign-in alive? It reads the person's memberships (user:read); a 401 or 403 means no. */
  async signedIn(): Promise<boolean> {
    try { await this.call("GET", "/memberships?per_page=50"); return true; }
    catch (e) { if (e instanceof CfError && (e.status === 401 || e.status === 403)) return false; throw e; }
  }

  async accounts(): Promise<CfAccount[]> {
    const r = await this.call<Json[]>("GET", "/accounts?per_page=50");
    return (r.result ?? []).filter((a) => typeof a?.id === "string").map((a) => ({ id: a.id, name: String(a.name ?? a.id) }));
  }

  /** Can this token deploy Workers in the account? A 403 means no. */
  async canDeploy(account: string): Promise<boolean> {
    try { await this.call("GET", `/accounts/${ENC(account)}/workers/scripts`); return true; }
    catch (e) { if (e instanceof CfError && (e.status === 403 || e.status === 401)) return false; throw e; }
  }

  /** Can this token manage Turnstile widgets? */
  async canTurnstile(account: string): Promise<boolean> {
    try { await this.call("GET", `/accounts/${ENC(account)}/challenges/widgets?per_page=1`); return true; }
    catch (e) { if (e instanceof CfError && (e.status === 403 || e.status === 401)) return false; throw e; }
  }

  /**
   * The Workers plan. "paid" when a subscription names the Workers Paid plan; "free" when the list was read and none
   * does; "unknown" when the token cannot read billing (the installer then shows the Paid wording).
   */
  async plan(account: string): Promise<CfPlan> {
    let subs: Json[];
    try { subs = (await this.call<Json[]>("GET", `/accounts/${ENC(account)}/subscriptions`)).result ?? []; }
    catch (e) {
      if (!(e instanceof CfError && e.status !== 0 && e.status < 500)) throw e;
      // A sign-in without billing read: the entitlements tell Paid from Free (src/cloudflare-usage.ts).
      try { return planFromEntitlements((await this.call<Json[]>("GET", `/accounts/${ENC(account)}/entitlements?per_page=500`)).result); }
      catch (e2) { if (e2 instanceof CfError && e2.status !== 0 && e2.status < 500) return "unknown"; throw e2; }
    }
    return subs.some((s) => /workers[_ -]?(paid|standard|bundled|unbound)/i.test(JSON.stringify([s?.rate_plan?.id, s?.rate_plan?.public_name, s?.product?.name, s?.component_values?.map?.((c: Json) => c?.name)]))) ? "paid" : "free";
  }

  /** Durable Object namespaces of the account, with the Worker each belongs to. */
  async doNamespaces(account: string): Promise<{ id: string; script: string }[]> {
    const r = await this.call<Json[]>("GET", `/accounts/${ENC(account)}/workers/durable_objects/namespaces?per_page=1000`);
    return (r.result ?? []).map((n) => ({ id: String(n?.id ?? ""), script: String(n?.script ?? "") }));
  }

  /**
   * One GraphQL Analytics query. Answers `data`; a refusal for the account (the sign-in cannot read analytics) throws
   * CfError 403 with code 10000, other errors CfError 400.
   */
  async graphql(query: string, variables: Record<string, unknown>): Promise<any> {
    let res: Response;
    try {
      res = await this.f(API_BASE + "/graphql", {
        method: "POST", headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify({ query, variables }), redirect: "error", signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new CfError(0, `Cloudflare did not answer (${(e as Error).name === "TimeoutError" ? "timed out" : "network error"})`);
    }
    let j: Json | null = null;
    try { j = JSON.parse(await res.text()); } catch { /* not JSON */ }
    const errors: { message?: string; extensions?: { code?: string } }[] = Array.isArray(j?.errors) ? j!.errors : [];
    const denied = res.status === 401 || res.status === 403 || errors.some((e) => /authz|unauthori[sz]ed|not authorized|permission/i.test(`${e.extensions?.code ?? ""} ${e.message ?? ""}`));
    if (denied) throw new CfError(403, "This sign-in cannot read analytics", [10000]);
    if (!res.ok || !j || errors.length) throw new CfError(res.ok ? 400 : res.status, (errors.map((e) => e.message).filter(Boolean).join("; ") || `Cloudflare answered ${res.status}`).slice(0, 300));
    return j.data;
  }

  /** The account's workers.dev subdomain, or null when it has none (confirmed absent). */
  async subdomain(account: string): Promise<string | null> {
    try {
      const r = await this.call<Json | null>("GET", `/accounts/${ENC(account)}/workers/subdomain`);
      return typeof r.result?.subdomain === "string" && r.result.subdomain ? r.result.subdomain : null;
    } catch (e) {
      if (e instanceof CfError && e.status === 404) return null;
      throw e;
    }
  }
  async setSubdomain(account: string, name: string): Promise<string> {
    const r = await this.call<Json>("PUT", `/accounts/${ENC(account)}/workers/subdomain`, { subdomain: name });
    return String(r.result?.subdomain ?? name);
  }

  /** Does a script of this name exist? */
  async scriptExists(account: string, name: string): Promise<boolean> {
    const r = await this.call("GET", `/accounts/${ENC(account)}/workers/scripts/${ENC(name)}`, undefined, { allow: [404] });
    return r.status !== 404;
  }

  /** Uploads a script. Answers what Cloudflare recorded: the script id, its migration tag and its content etag. */
  async upload(account: string, name: string, form: FormData): Promise<{ id: string; tag: string; etag: string }> {
    const r = await this.call<Json>("PUT", `/accounts/${ENC(account)}/workers/scripts/${ENC(name)}`, form);
    const x = r.result ?? {};
    return { id: String(x.id ?? ""), tag: String(x.migration_tag ?? ""), etag: String(x.etag ?? "") };
  }

  /** What identifies this script now: id, tag, etag, the live deployment and version, and the INSTALL_ID binding. */
  async identity(account: string, name: string): Promise<ScriptIdentity | null> {
    const a = ENC(account), n = ENC(name);
    const list = await this.call<Json[]>("GET", `/accounts/${a}/workers/scripts`);
    const s = (list.result ?? []).find((x) => x?.id === name);
    if (!s) return null;
    const settings = await this.call<Json>("GET", `/accounts/${a}/workers/scripts/${n}/settings`);
    const dep = await this.call<Json>("GET", `/accounts/${a}/workers/scripts/${n}/deployments`, undefined, { allow: [404] });
    const d0 = dep.result?.deployments?.[0];
    const binding = (settings.result?.bindings ?? []).find((b: Json) => b?.name === "INSTALL_ID");
    return {
      scriptId: String(s.id),
      scriptTag: String(s.migration_tag ?? ""),
      etag: String(s.etag ?? ""),
      deploymentId: String(d0?.id ?? ""),
      versionId: String(d0?.versions?.[0]?.version_id ?? ""),
      installId: String(binding?.text ?? ""),
    };
  }

  async setSecret(account: string, name: string, secret: string, text: string): Promise<void> {
    await this.call("PUT", `/accounts/${ENC(account)}/workers/scripts/${ENC(name)}/secrets`, { name: secret, text, type: "secret_text" });
  }
  async enableSubdomain(account: string, name: string): Promise<void> {
    await this.call("POST", `/accounts/${ENC(account)}/workers/scripts/${ENC(name)}/subdomain`, { enabled: true, previews_enabled: false });
  }
  async createTurnstile(account: string, host: string): Promise<{ sitekey: string; secret: string }> {
    const r = await this.call<Json>("POST", `/accounts/${ENC(account)}/challenges/widgets`, { name: "Canvas Cloud", domains: [host], mode: "managed" });
    return { sitekey: String(r.result?.sitekey ?? ""), secret: String(r.result?.secret ?? "") };
  }
  /** The zone named exactly `name` in this account, or null. */
  async zone(account: string, name: string): Promise<{ id: string; status: string } | null> {
    const r = await this.call<Json[]>("GET", `/zones?name=${ENC(name)}&account.id=${ENC(account)}`);
    const z = (r.result ?? []).find((x) => x?.name === name);
    return z ? { id: String(z.id), status: String(z.status) } : null;
  }
  /** Attaches `hostname` to the Worker as a Workers Custom Domain. Never replaces a DNS record that is already there. */
  async attachDomain(account: string, hostname: string, script: string, zoneId: string): Promise<{ id: string }> {
    const r = await this.call<Json>("PUT", `/accounts/${ENC(account)}/workers/domains`,
      { hostname, service: script, zone_id: zoneId, environment: "production", override_existing_dns_record: false });
    return { id: String(r.result?.id ?? "") };
  }
  async detachDomain(account: string, id: string): Promise<void> {
    await this.call("DELETE", `/accounts/${ENC(account)}/workers/domains/${ENC(id)}`, undefined, { allow: [404] });
  }
  /** Sets the hostnames a Turnstile widget accepts (Cloudflare wants its name and mode with them). */
  async setTurnstileDomains(account: string, sitekey: string, domains: string[]): Promise<void> {
    await this.call("PUT", `/accounts/${ENC(account)}/challenges/widgets/${ENC(sitekey)}`, { name: "Canvas Cloud", mode: "managed", domains });
  }
  async deleteSecret(account: string, name: string, secret: string): Promise<void> {
    await this.call("DELETE", `/accounts/${ENC(account)}/workers/scripts/${ENC(name)}/secrets/${ENC(secret)}`, undefined, { allow: [404] });
  }
  async deleteTurnstile(account: string, sitekey: string): Promise<void> {
    await this.call("DELETE", `/accounts/${ENC(account)}/challenges/widgets/${ENC(sitekey)}`, undefined, { allow: [404] });
  }
  /** An ordinary delete, never force: Cloudflare says why when it refuses. */
  async deleteScript(account: string, name: string): Promise<void> {
    await this.call("DELETE", `/accounts/${ENC(account)}/workers/scripts/${ENC(name)}`, undefined, { allow: [404] });
  }
}

/** The multipart body of a script upload: the metadata part, then each bundle module under its own name and type. */
export function uploadForm(metadata: Json, manifest: WorkerBundleManifest, files: Map<string, Uint8Array>): FormData {
  const TYPES = { esm: "application/javascript+module", text: "text/plain", data: "application/octet-stream", wasm: "application/wasm" } as const;
  const form = new FormData();
  form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  for (const m of manifest.modules) {
    const bytes = files.get(m.name);
    if (!bytes) throw new Error(`The Worker bundle is missing ${m.name}`);
    form.set(m.name, new Blob([bytes as BlobPart], { type: TYPES[m.type] }), m.name);
  }
  return form;
}

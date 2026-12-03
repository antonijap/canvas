import { env } from "cloudflare:test";
import { expect } from "vitest";
import worker from "../src/index.ts";
import type { Env } from "../src/env.ts";
import { newSecret } from "../src/auth.ts";
import type { Op, OpEnvelope, ServerMessage } from "../../../protocol.ts";

export const bindings = env as unknown as Env & { OWNER_TOKEN: string };
export const ORIGIN = "https://canvas-cloud-abc123.studio.workers.dev";
export const ownerToken = () => bindings.OWNER_TOKEN;

export interface CallOptions { token?: string | null; method?: string; body?: unknown; headers?: Record<string, string>; raw?: BodyInit; env?: Env }

export function call(path: string, o: CallOptions = {}): Promise<Response> {
  const method = o.method ?? (o.body === undefined && o.raw === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.headers ?? {}) };
  if (o.token !== null) headers.authorization = `Bearer ${o.token ?? ownerToken()}`;
  return worker.fetch(new Request(ORIGIN + path, {
    method, headers, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : o.raw !== undefined ? { body: o.raw } : {}),
  }), o.env ?? bindings);
}

/** The owner's device, bootstrapped (idempotent: the same token again answers the same owner). */
export async function owner(): Promise<string> {
  const r = await call("/v1/bootstrap", { method: "POST", body: { device: { name: "Anna's Mac" } } });
  expect(r.status).toBe(200);
  return ownerToken();
}

export async function invite(label: string, role?: string): Promise<{ code: string; personId: string; expiresAt: string; link?: string }> {
  await owner();
  const r = await call("/v1/admin/invites", { body: { label, ...(role ? { role } : {}) } });
  expect(r.status).toBe(200);
  return r.json();
}

export async function join(code: string, token = newSecret("ccd"), device = "Ben's Mac"): Promise<{ token: string; status: number; body: any }> {
  const r = await call("/v1/join", { token: code, body: { token, device } });
  return { token, status: r.status, body: await r.json() };
}

/** A new person with one device: answers the device token and the person id. */
export async function member(role: "editor" | "commenter" | "viewer" = "editor", label = `Ben ${crypto.randomUUID().slice(0, 8)}`) {
  const inv = await invite(label, role);
  const j = await join(inv.code);
  expect(j.status).toBe(200);
  return { token: j.token, id: inv.personId as string };
}

export function envelope(doc: string, op?: Op): OpEnvelope {
  return {
    opId: crypto.randomUUID(), doc, at: new Date().toISOString(),
    op: op ?? { kind: "thread.create", thread: crypto.randomUUID(), comment: crypto.randomUUID(), body: "Hello", anchor: { x: 1, y: 2 } },
  };
}

export function inbox(socket: WebSocket) {
  const messages: any[] = [];
  const waiters: ((message: any) => void)[] = [];
  socket.addEventListener("message", e => {
    const value = JSON.parse(e.data as string);
    const waiting = waiters.shift();
    if (waiting) waiting(value); else messages.push(value);
  });
  const next = (): Promise<any> => messages.length ? Promise.resolve(messages.shift()) : new Promise(resolve => waiters.push(resolve));
  /** The next message of a type, skipping others. */
  const until = async (type: string, limit = 20): Promise<any> => {
    for (let i = 0; i < limit; i++) { const m = await next(); if (m.type === type) return m; }
    throw new Error(`no ${type} message`);
  };
  return { next, until, pending: messages };
}

export function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise(resolve => socket.addEventListener("close", e => resolve({ code: e.code, reason: e.reason })));
}

export async function connect(path: string, token = ownerToken()) {
  const r = await call(path, { token, headers: { Upgrade: "websocket" } });
  expect(r.status).toBe(101);
  const socket = r.webSocket!;
  socket.accept();
  return { socket, ...inbox(socket), closed: closed(socket) };
}

export type { ServerMessage };

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtemp, readFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalHttpAuth } from "../src/httpAuth.js";
import { Transport } from "../../webview/src/transport/client.js";

const port = 46317;

function http(path: string, headers: Record<string, string> = {}, method = "GET") {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, res => {
      let body = "";
      res.on("data", b => { body += b; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("HTTP gate rejects anonymous, spoofed and stale capabilities; preserves authorized RPC and callback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agentnet-auth-"));
  let auth = createLocalHttpAuth(port, dir);
  let exports = 0;
  const server = createServer((req, res) => {
    const path = new URL(req.url!, `http://127.0.0.1:${port}`).pathname;
    if (auth.handle(req, res, path)) return;
    if (path === "/rpc") { exports++; res.writeHead(204).end(); }
    else if (path === "/events") res.end("event: client\ndata: {\"client\":\"c1\"}\n\n");
    else res.end("public UI or OAuth callback");
  });
  await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
  try {
    assert.equal((await http("/events")).status, 503);
    await auth.publishLaunchUrl();
    const firstUrl = (await readFile(auth.launchFile, "utf8")).trim();
    const token = new URLSearchParams(new URL(firstUrl).hash.slice(1)).get("agentnet_session")!;
    const authorized = { authorization: `Bearer ${token}` };
    assert.equal((await stat(auth.launchFile)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, "localhost-auth"))).mode & 0o777, 0o700);
    for (const path of ["/events", "/rpc?client=c1", "/session"]) {
      assert.equal((await http(path)).status, 401);
      assert.equal((await http(`${path}${path.includes("?") ? "&" : "?"}token=${token}`)).status, 401);
      assert.equal((await http(path, { cookie: `agentnet_local_${port}=${token}` })).status, 401);
      assert.equal((await http(path, { authorization: `Bearer ${"0".repeat(64)}` })).status, 401);
      assert.equal((await http(path, { ...authorized, origin: "https://untrusted.example" })).status, 403);
      assert.equal((await http(path, { ...authorized, host: `rebind.example:${port}` })).status, 403);
      assert.equal((await http(path, { ...authorized, "sec-fetch-site": "cross-site" })).status, 403);
    }
    assert.equal(exports, 0);
    assert.equal((await http("/session", authorized)).status, 204);
    assert.equal((await http("/session", authorized, "POST")).status, 405);
    const rpc = await http("/rpc?client=c1", { ...authorized, origin: `http://127.0.0.1:${port}` }, "POST");
    assert.equal(rpc.status, 204);
    assert.equal(rpc.headers["cache-control"], "no-store");
    assert.equal(rpc.headers["set-cookie"], undefined);
    assert.equal(exports, 1);
    assert.equal((await http("/events", authorized)).status, 200);
    assert.equal((await http("/oauth/google/callback?state=existing-state")).status, 200);
    assert.equal((await http("/")).body.includes(token), false);
    auth = createLocalHttpAuth(port, dir);
    await auth.publishLaunchUrl();
    assert.equal((await http("/session", authorized)).status, 401);
    assert.notEqual((await readFile(auth.launchFile, "utf8")).trim(), firstUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("authentication refuses a symlinked private directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agentnet-auth-link-"));
  const other = await mkdtemp(join(tmpdir(), "agentnet-auth-target-"));
  await symlink(other, join(dir, "localhost-auth"));
  await assert.rejects(createLocalHttpAuth(port, dir).publishLaunchUrl(), /symlink/);
});

async function until(predicate: () => boolean, timeout = 2200) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Expected transport result did not arrive");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test("browser transport authenticates streams/RPC, decodes split UTF-8, replays cursor and cancels on close", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const token = "a".repeat(64);
  const storage = new Map<string, string>();
  let currentUrl = new URL(`http://127.0.0.1:${port}/#agentnet_session=${token}`);
  const calls: { url: string; options: RequestInit }[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const events: unknown[] = [];
  Object.assign(globalThis, { window: {
    get location() { return currentUrl; },
    history: { replaceState(_a: unknown, _b: string, url: URL) { currentUrl = new URL(url); } },
    sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  } });
  globalThis.fetch = (async (url: string, options: RequestInit = {}) => {
    calls.push({ url, options });
    assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${token}`);
    assert.equal(options.credentials, "omit");
    assert.equal(currentUrl.hash, "");
    assert.equal(url.includes(token), false);
    if (url === "/session" || url.startsWith("/rpc")) return new Response(null, { status: 204 });
    return new Response(new ReadableStream({
      start(controller) {
        streams.push(controller);
        options.signal?.addEventListener("abort", () => controller.error(new DOMException("closed", "AbortError")), { once: true });
        controller.enqueue(new TextEncoder().encode("event: client\r\ndata: {\"client\":\"c1\"}\r\n\r\n"));
      },
    }));
  }) as typeof fetch;
  const transport = new Transport();
  transport.onEvent(event => events.push(event));
  try {
    transport.open(); transport.open();
    await until(() => transport.getClientId() === "c1");
    assert.equal(calls.filter(c => c.url === "/session").length, 1);
    const data = new TextEncoder().encode("id: 7\ndata: {\"type\":\"toast\",\"text\":\"안녕\"}\n\n");
    for (const byte of data) streams[0].enqueue(new Uint8Array([byte]));
    await until(() => events.some((e: any) => e.text === "안녕"));
    await transport.post({ type: "wallet" });
    assert.equal(calls.at(-1)?.url, "/rpc?client=c1");
    streams[0].close();
    await until(() => calls.some(c => c.url === "/events?client=c1&cursor=7"));
    transport.reopen();
    await until(() => streams.length === 3);
    assert.equal(calls.at(-1)?.url, "/events");
    transport.close();
    const count = calls.length;
    await transport.post({ type: "wallet" });
    assert.equal(calls.length, count);
  } finally {
    transport.close(); globalThis.fetch = originalFetch; Object.assign(globalThis, { window: originalWindow });
  }
});

test("missing capability fails closed without requests", async () => {
  const originalFetch = globalThis.fetch, originalWindow = globalThis.window;
  let calls = 0;
  Object.assign(globalThis, { window: { location: new URL(`http://127.0.0.1:${port}/`), sessionStorage: { getItem: () => null } } });
  globalThis.fetch = (async () => { calls++; throw new Error("Unexpected request"); }) as typeof fetch;
  const events: any[] = [], transport = new Transport();
  transport.onEvent(event => events.push(event));
  try {
    transport.open();
    await until(() => events.some(e => e.type === "localAuthRequired"));
    assert.equal(calls, 0);
  } finally {
    transport.close(); globalThis.fetch = originalFetch; Object.assign(globalThis, { window: originalWindow });
  }
});

test("closing during bootstrap prevents a late response from opening a stream", async () => {
  const originalFetch = globalThis.fetch, originalWindow = globalThis.window;
  let finish!: (response: Response) => void;
  let calls = 0;
  Object.assign(globalThis, { window: {
    location: new URL(`http://127.0.0.1:${port}/`),
    sessionStorage: { getItem: () => "a".repeat(64) },
  } });
  globalThis.fetch = (() => {
    calls++;
    return new Promise<Response>(resolve => { finish = resolve; });
  }) as typeof fetch;
  const transport = new Transport();
  try {
    transport.open();
    assert.equal(calls, 1);
    transport.close();
    finish(new Response(null, { status: 204 }));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(calls, 1);
    assert.equal(transport.getClientId(), null);
  } finally {
    transport.close(); globalThis.fetch = originalFetch; Object.assign(globalThis, { window: originalWindow });
  }
});

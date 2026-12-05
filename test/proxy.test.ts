import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { createSyncProxy, tokenMatches } from "../src/proxy.ts";

const TOKEN = "sync-token-0123456789abcdef0123456789ab";
const CAP = 64 * 1024;

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

let hub: Server;
let proxy: Server;
let base: string;
let seen: Seen[] = [];

before(async () => {
  // A stand-in hub that records what reaches it and answers with a body it streams in two parts.
  hub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200, { "content-type": "application/protobuf", connection: "close", "set-cookie": "x=1" });
      res.write("part-1|");
      setTimeout(() => res.end("part-2"), 20);
    });
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
  const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  proxy = createServer(createSyncProxy({ token: TOKEN, hubUrl, maxBodyBytes: CAP, log: () => {} }));
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((r) => proxy.close(r));
  await new Promise((r) => hub.close(r));
});

beforeEach(() => {
  seen = [];
});

const call = (path: string, init: RequestInit & { token?: string | null } = {}) => {
  const headers = new Headers(init.headers);
  if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? TOKEN}`);
  return fetch(`${base}${path}`, { method: "POST", body: "payload", ...init, headers });
};

test("rejects a missing, wrong, truncated or non-bearer token without touching the hub", async () => {
  for (const [label, init] of [
    ["missing", { token: null }],
    ["wrong", { token: `${TOKEN.slice(0, -1)}X` }],
    ["longer", { token: `${TOKEN}0` }],
    ["shorter", { token: TOKEN.slice(0, -1) }],
    ["basic", { token: null, headers: { authorization: `Basic ${TOKEN}` } }],
    ["bare", { token: null, headers: { authorization: TOKEN } }],
  ] as const) {
    const res = await call("/v2/pipeline", init);
    assert.equal(res.status, 401, label);
    assert.equal(res.headers.get("www-authenticate"), "Bearer");
  }
  assert.equal(seen.length, 0);
  assert.equal(tokenMatches(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(tokenMatches(undefined, TOKEN), false);
});

test("forwards only POST /v2/pipeline and POST /pull-updates, nothing else", async () => {
  for (const path of [
    "/", "/healthz", "/api/ingest", "/info", "/export/1", "/sync/1/0/10",
    "/db/events/v2/pipeline", "/db/events/pull-updates", "/v2/pipeline?x=1", "/pull-updates/", "/V2/PIPELINE",
  ]) {
    assert.equal((await call(path)).status, 404, path);
  }
  assert.equal((await call("/pull-updates", { method: "GET", body: undefined })).status, 405);
  assert.equal((await call("/v2/pipeline", { method: "PUT" })).status, 405);
  assert.equal(seen.length, 0, "nothing reached the hub");
});

test("forwards an allowed request with its body, without the token, and streams the answer back", async () => {
  for (const path of ["/v2/pipeline", "/pull-updates"]) {
    const res = await call(path, { headers: { "content-type": "application/json", cookie: "a=b" }, body: JSON.stringify({ path }) });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "part-1|part-2");
    assert.equal(res.headers.get("content-type"), "application/protobuf");
    assert.equal(res.headers.get("set-cookie"), null);
  }
  assert.deepEqual(seen.map((s) => [s.method, s.url]), [["POST", "/v2/pipeline"], ["POST", "/pull-updates"]]);
  for (const s of seen) {
    assert.equal(s.headers.authorization, undefined, "the token never reaches the hub");
    assert.equal(s.headers.cookie, undefined);
    assert.equal(s.headers["content-type"], "application/json");
    assert.equal(s.headers["content-length"], String(s.body.length));
    assert.equal(s.headers["transfer-encoding"], undefined);
  }
  assert.deepEqual(JSON.parse(seen[0]!.body.toString()), { path: "/v2/pipeline" });
});

test("a chunked upload reaches the hub as one Content-Length body", async () => {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("abc"));
      c.enqueue(new TextEncoder().encode("def"));
      c.close();
    },
  });
  const res = await call("/v2/pipeline", { body: stream, duplex: "half" } as RequestInit);
  assert.equal(res.status, 200);
  assert.equal(seen[0]!.body.toString(), "abcdef");
  assert.equal(seen[0]!.headers["content-length"], "6");
});

test("caps the body size, declared or streamed, before contacting the hub", async () => {
  assert.equal((await call("/v2/pipeline", { body: "x".repeat(CAP + 1) })).status, 413);
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < 3; i++) c.enqueue(new Uint8Array(CAP / 2));
      c.close();
    },
  });
  const res = await call("/v2/pipeline", { body: stream, duplex: "half" } as RequestInit).catch(() => null);
  if (res) assert.equal(res.status, 413);
  assert.equal(seen.length, 0);
  assert.equal((await call("/v2/pipeline", { body: "x".repeat(CAP) })).status, 200);
});

test("answers 502 when the hub is down", async () => {
  const down = createServer(createSyncProxy({ token: TOKEN, hubUrl: "http://127.0.0.1:1", log: () => {} }));
  await new Promise<void>((r) => down.listen(0, "127.0.0.1", r));
  const res = await fetch(`http://127.0.0.1:${(down.address() as AddressInfo).port}/pull-updates`, {
    method: "POST", body: "x", headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 502);
  await new Promise((r) => down.close(r));
});

test("refuses a short token or a non-http hub at start", () => {
  assert.throws(() => createSyncProxy({ token: "short", hubUrl: "http://127.0.0.1:8792" }), /at least 32/);
  assert.throws(() => createSyncProxy({ token: TOKEN, hubUrl: "https://hub.example" }), /http:\/\//);
});

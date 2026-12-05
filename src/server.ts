// Two HTTP listeners from one process:
//   public  read-only: the page, static assets, GET /api/events, /healthz (the only one to expose publicly)
//   sync    the authenticating proxy to the Turso sync hub (src/proxy.ts), bound to a private address
// Plain node:http, no framework.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { gridRange, parseMonth, render, todayISO, type CalData } from "../public/calendar.js";
import { dayNumber } from "./dates.ts";
import { createSyncProxy } from "./proxy.ts";
import type { CalendarSource } from "./reader.ts";

export const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
export const MAX_RANGE_DAYS = 62;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".jpg": "image/jpeg",
  ".png": "image/png",
};

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
};

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

interface Asset {
  body: Buffer;
  gzip: Buffer | null;
  type: string;
  etag: string;
  hash: string;
}

/** Load every file under public/ into memory once (it is small), gzipping the text ones. */
function loadAssets(dir: string): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      const type = TYPES[extname(name)];
      if (!type) continue;
      const rel = relative(dir, full).split(sep).join("/");
      const body = readFileSync(full);
      const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
      const text = /^(text|image\/svg)/.test(type);
      assets.set(rel, { body, gzip: text ? gzipSync(body, { level: 9 }) : null, type, etag: `"${hash}"`, hash });
    }
  };
  walk(dir);
  versionModuleImports(assets);
  return assets;
}

const IMPORT_SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])\.\/([\w-]+\.js)\2/g;

/**
 * Pin each relative `./x.js` import inside our modules to `./x.js?v=<hash>`, so a fresh page never
 * pairs a new module with a stale cached dependency (a CDN in front can stretch browser caching of
 * unversioned files to hours). A module's hash covers its rewritten text, so it changes whenever
 * any dependency changes. The modules are flat siblings in public/; an import cycle is left as is.
 */
function versionModuleImports(assets: Map<string, Asset>): void {
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (rel: string): void => {
    if (done.has(rel) || visiting.has(rel)) return;
    const a = assets.get(rel);
    if (!a || !rel.endsWith(".js")) return;
    visiting.add(rel);
    const base = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "";
    const text = a.body.toString("utf8").replace(IMPORT_SPECIFIER, (whole, lead: string, q: string, name: string) => {
      const dep = base + name;
      visit(dep);
      const d = assets.get(dep);
      return d && done.has(dep) ? `${lead}${q}./${name}?v=${d.hash}${q}` : whole;
    });
    visiting.delete(rel);
    if (text !== a.body.toString("utf8")) {
      const body = Buffer.from(text);
      const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
      assets.set(rel, { ...a, body, gzip: gzipSync(body, { level: 9 }), etag: `"${hash}"`, hash });
    }
    done.add(rel);
  };
  for (const rel of [...assets.keys()]) visit(rel);
}

function send(req: IncomingMessage, res: ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}): void {
  const buf = typeof body === "string" ? Buffer.from(body) : body;
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "content-length": String(buf.length), ...headers });
  res.end(req.method === "HEAD" ? undefined : buf);
}

function json(req: IncomingMessage, res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  send(req, res, status, "application/json; charset=utf-8", JSON.stringify(value), { "cache-control": "no-store", ...headers });
}

function acceptsGzip(req: IncomingMessage): boolean {
  return /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
}

/** Embed JSON inside a <script type="application/json"> safely. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export interface AppOptions {
  source: CalendarSource;
  syncToken: string;
  hubUrl: string;
  publicDir?: string;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface App {
  publicHandler: (req: IncomingMessage, res: ServerResponse) => void;
  syncHandler: (req: IncomingMessage, res: ServerResponse) => void;
}

export function createApp(opts: AppOptions): App {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => console.log(line));
  const assets = loadAssets(opts.publicDir ?? DEFAULT_PUBLIC_DIR);
  const template = assets.get("index.html");
  if (!template) throw new Error("public/index.html is missing");
  // Versioned asset URLs in the page, so they can be cached for a year.
  const page = template.body
    .toString("utf8")
    .replace(/\/assets\/([\w./-]+)/g, (whole, path: string) => {
      const a = assets.get(path);
      return a ? `/assets/${path}?v=${a.hash}` : whole;
    });

  const calendarData = (from: string, to: string): Promise<CalData> => opts.source.data(from, to);

  async function servePage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const today = todayISO(now());
    const asked = url.searchParams.get("month");
    const month = parseMonth(asked) ?? today.slice(0, 7);
    const { from, to } = gridRange(month);
    const data = await calendarData(from, to);
    const view = render(data, month, today);
    const fill: Record<string, string> = {
      title: view.title,
      grid: view.grid,
      agenda: view.agenda,
      notice: view.notice,
      updated: view.updated,
      prev: view.prev,
      next: view.next,
      current: view.current,
      data: scriptJson({ month, data }),
    };
    const html = page.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => fill[key] ?? whole);
    const headers: Record<string, string> = { "cache-control": "no-cache", "content-security-policy": CSP, vary: "accept-encoding" };
    if (acceptsGzip(req)) {
      send(req, res, 200, TYPES[".html"]!, gzipSync(html), { ...headers, "content-encoding": "gzip" });
    } else {
      send(req, res, 200, TYPES[".html"]!, html, headers);
    }
  }

  function serveAsset(req: IncomingMessage, res: ServerResponse, url: URL, path: string): void {
    const a = path === "index.html" ? undefined : assets.get(path);
    if (!a) return json(req, res, 404, { error: "not found" });
    const versioned = url.searchParams.get("v") === a.hash;
    const headers: Record<string, string> = {
      etag: a.etag,
      vary: "accept-encoding",
      "cache-control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=300",
    };
    if (req.headers["if-none-match"] === a.etag) {
      res.writeHead(304, { ...SECURITY_HEADERS, ...headers });
      res.end();
      return;
    }
    if (a.gzip && acceptsGzip(req)) send(req, res, 200, a.type, a.gzip, { ...headers, "content-encoding": "gzip" });
    else send(req, res, 200, a.type, a.body, headers);
  }

  async function serveEvents(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const a = dayNumber(from);
    const b = dayNumber(to);
    if (a === null || b === null) return json(req, res, 400, { error: "from and to must be dates YYYY-MM-DD" });
    if (b < a) return json(req, res, 400, { error: "to is before from" });
    if (b - a + 1 > MAX_RANGE_DAYS) return json(req, res, 400, { error: `at most ${MAX_RANGE_DAYS} days per request` });
    json(req, res, 200, await calendarData(from!, to!), { "cache-control": "public, max-age=60" });
  }

  const publicHandler = (req: IncomingMessage, res: ServerResponse): void => {
    void handlePublic(req, res);
  };

  async function handlePublic(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      const known = path === "/" || path === "/healthz" || path === "/api/events" || path.startsWith("/assets/");
      if (!known) return json(req, res, 404, { error: "not found" });
      if (req.method !== "GET" && req.method !== "HEAD") {
        return json(req, res, 405, { error: "method not allowed" }, { allow: "GET, HEAD" });
      }
      if (path === "/") return await servePage(req, res, url);
      if (path === "/healthz") return json(req, res, 200, await opts.source.health());
      if (path === "/api/events") return await serveEvents(req, res, url);
      return serveAsset(req, res, url, path.slice("/assets/".length));
    } catch (error) {
      log(`public error: ${(error as Error).message}`);
      if (!res.headersSent) json(req, res, 500, { error: "internal error" });
      else res.destroy();
    }
  }

  const syncHandler = createSyncProxy({ token: opts.syncToken, hubUrl: opts.hubUrl, log });

  return { publicHandler, syncHandler };
}

export interface Listen {
  host: string;
  port: number;
}

/** "127.0.0.1:8790" or "[::1]:8791". */
export function parseListen(value: string, name: string): Listen {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\s]+)):(\d{1,5})$/.exec(value.trim());
  const port = Number(m?.[3]);
  if (!m || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`${name} must be host:port, got ${JSON.stringify(value)}`);
  return { host: (m[1] ?? m[2])!, port };
}

function harden(server: Server): Server {
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  return server;
}

function listen(server: Server, at: Listen): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(at.port, at.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export interface Running {
  publicServer: Server;
  syncServer: Server;
  close(): Promise<void>;
}

export async function startServers(app: App, publicAt: Listen, syncAt: Listen): Promise<Running> {
  const publicServer = harden(createServer(app.publicHandler));
  const syncServer = harden(createServer(app.syncHandler));
  // A first pull of a big replica can take a while; the proxy has its own upstream timeout.
  syncServer.requestTimeout = 180_000;
  await listen(publicServer, publicAt);
  try {
    await listen(syncServer, syncAt);
  } catch (error) {
    publicServer.close();
    throw error;
  }
  const close = (s: Server) =>
    new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeIdleConnections();
    });
  return {
    publicServer,
    syncServer,
    close: async () => {
      await Promise.all([close(publicServer), close(syncServer)]);
    },
  };
}

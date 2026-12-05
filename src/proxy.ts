// The sync listener: an authenticating reverse proxy in front of the Turso sync hub, whose own
// --sync-server has no authentication and listens on loopback only.
//
// It forwards exactly the two requests @tursodatabase/sync 0.8.2 makes against a single-database
// hub (POST /v2/pipeline to push, POST /pull-updates to pull), and only after a constant-time
// bearer check. The request body is read in full, up to a cap, before the hub is contacted: the
// 0.8.2 hub serves one connection at a time and only understands Content-Length bodies, so a slow
// or chunked upload must never reach it. Responses are streamed back as they arrive.

import { createHash, timingSafeEqual } from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";

export const SYNC_PATHS: ReadonlySet<string> = new Set(["/v2/pipeline", "/pull-updates"]);
export const MAX_SYNC_BODY_BYTES = 16 * 1024 * 1024;

/** Constant-time bearer check: both sides hashed first, so length does not leak either. */
export function tokenMatches(header: string | undefined, expected: string): boolean {
  const m = /^Bearer ([^\s]+)$/.exec(header ?? "");
  const given = createHash("sha256").update(m?.[1] ?? "").digest();
  const want = createHash("sha256").update(expected).digest();
  return timingSafeEqual(given, want) && m !== null;
}

// Hop-by-hop and credential headers never cross the proxy.
const DROP_REQUEST = new Set([
  "authorization", "host", "connection", "keep-alive", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade", "cookie", "content-length", "expect",
]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "trailer", "upgrade", "set-cookie"]);

export interface ProxyOptions {
  token: string;
  hubUrl: string;
  maxBodyBytes?: number;
  upstreamTimeoutMs?: number;
  log?: (line: string) => void;
}

function reply(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error });
  res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "cache-control": "no-store", ...headers });
  res.end(body);
}

export function createSyncProxy(opts: ProxyOptions): (req: IncomingMessage, res: ServerResponse) => void {
  if (opts.token.length < 32) throw new Error("the sync token must be at least 32 characters");
  const hub = new URL(opts.hubUrl);
  if (hub.protocol !== "http:") throw new Error("the hub URL must be http:// (it is on loopback)");
  const cap = opts.maxBodyBytes ?? MAX_SYNC_BODY_BYTES;
  const log = opts.log ?? ((line: string) => console.log(line));

  return (req, res) => {
    // Exact paths only: no query strings, no /db/<name>/... multi-database routes.
    if (!SYNC_PATHS.has(req.url ?? "")) {
      req.resume();
      return reply(res, 404, "not found");
    }
    if (req.method !== "POST") {
      req.resume();
      return reply(res, 405, "method not allowed", { allow: "POST" });
    }
    if (!tokenMatches(req.headers.authorization, opts.token)) {
      req.resume();
      return reply(res, 401, "unauthorized", { "www-authenticate": "Bearer", connection: "close" });
    }
    const declared = req.headers["content-length"] === undefined ? NaN : Number(req.headers["content-length"]);
    if (declared > cap) {
      req.resume();
      return reply(res, 413, `body is larger than ${cap} bytes`, { connection: "close" });
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > cap) {
        aborted = true;
        chunks.length = 0;
        reply(res, 413, `body is larger than ${cap} bytes`, { connection: "close" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => {
      aborted = true;
    });
    req.on("end", () => {
      if (aborted) return;
      const body = Buffer.concat(chunks, size);
      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && !DROP_REQUEST.has(name)) headers[name] = value;
      }
      headers["content-length"] = String(body.length);
      const upstream = httpRequest(
        {
          protocol: hub.protocol,
          hostname: hub.hostname,
          port: hub.port,
          method: "POST",
          path: req.url,
          headers,
          timeout: opts.upstreamTimeoutMs ?? 120_000,
          agent: false,
        },
        (up) => {
          const out: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(up.headers)) {
            if (value !== undefined && !DROP_RESPONSE.has(name)) out[name] = value;
          }
          res.writeHead(up.statusCode ?? 502, out);
          up.pipe(res);
          up.on("error", () => res.destroy());
        },
      );
      upstream.on("timeout", () => upstream.destroy(new Error("hub timed out")));
      upstream.on("error", (error) => {
        log(`sync proxy: hub request failed: ${error.message}`);
        reply(res, 502, "sync hub unavailable");
      });
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      upstream.end(body);
    });
  };
}

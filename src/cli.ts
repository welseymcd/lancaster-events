// lancaster-events: one entry point for every process.
//
//   collect [--dry-run]                    calendar-API venues -> writer replica -> hub
//   agent-venues [--dry-run] [venueId...]  weekly agent research -> writer replica -> hub
//   serve                                  the calendar page, read-only replica, and the sync proxy
//
// Configuration is environment only (see README). Never prints a token. Exits non-zero when any
// venue failed, after writing the ones that worked, so a timer unit surfaces partial failures.

import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_VENUES, agyRunner, DEFAULT_CRAWL_SERVER } from "./collectors/agent-venues.ts";
import { collectCalendarVenues } from "./collectors/venues.ts";
import { DEFAULT_COLLECT_WEEKS, runAgentVenues, runCollect, type RunResult } from "./pipeline.ts";
import { ReplicaReader } from "./reader.ts";
import { createApp, parseListen, startServers } from "./server.ts";
import { openWriter } from "./writer.ts";

const USAGE = `usage: lancaster-events <command>
  collect [--dry-run]                    fetch the calendar-API venues and write them
  agent-venues [--dry-run] [venueId...]  research the agent venues and write them (${AGENT_VENUES.map((v) => v.venueId).join(", ")})
  serve                                  serve the calendar and the sync proxy`;

class UsageError extends Error {}

function log(line: string): void {
  console.log(line);
}

/** A token file: from the env var, else systemd's LoadCredential directory. */
function readTokenFile(envName: string, credentialName: string): string {
  const path =
    process.env[envName] || (process.env.CREDENTIALS_DIRECTORY ? join(process.env.CREDENTIALS_DIRECTORY, credentialName) : "");
  if (!path) throw new Error(`set ${envName} (or run under systemd with LoadCredential=${credentialName}:<path>)`);
  let token: string;
  try {
    token = readFileSync(path, "utf8").trim();
  } catch (error) {
    throw new Error(`cannot read ${envName} file: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
  }
  if (token.length < 32 || /\s/.test(token)) throw new Error(`${envName} file does not hold a token (32+ characters, no spaces)`);
  return token;
}

function stateDir(): string {
  return (
    process.env.STATE_DIRECTORY?.split(":")[0] ||
    join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "lancaster-events")
  );
}

async function withWriter(dryRun: boolean, run: (writer: Awaited<ReturnType<typeof openWriter>> | null) => Promise<RunResult>): Promise<RunResult> {
  if (dryRun) return run(null);
  const url = process.env.EVENTS_SYNC_URL;
  if (!url) throw new Error("set EVENTS_SYNC_URL to the sync proxy, e.g. http://<HUB_HOST>:8791");
  const writer = await openWriter({
    path: process.env.EVENTS_WRITER_REPLICA || join(stateDir(), "writer.db"),
    url,
    authToken: readTokenFile("EVENTS_SYNC_TOKEN_FILE", "sync-token"),
  });
  try {
    return await run(writer);
  } finally {
    await writer.close();
  }
}

function report(name: string, result: RunResult): void {
  const c = result.changes;
  log(
    `${name} ${result.failed.length ? "PARTIAL" : "ok"}: ${result.written.length} venue(s), ${result.events} event(s), ` +
      `${result.rangeStart}..${result.rangeEnd}` +
      (c ? `; ${c.inserted} inserted, ${c.updated} updated, ${c.deleted} deleted` : "; dry run, nothing written") +
      (result.failed.length ? `; failed: ${result.failed.join(", ")}` : ""),
  );
  if (result.failed.length) process.exitCode = 1;
}

async function collect(args: string[]): Promise<void> {
  const dryRun = args.includes("--dry-run");
  if (args.some((a) => a !== "--dry-run")) throw new UsageError();
  const weeks = Number(process.env.COLLECT_WEEKS || DEFAULT_COLLECT_WEEKS);
  const result = await withWriter(dryRun, (writer) =>
    runCollect({ collect: (range) => collectCalendarVenues({ range, log }), writer, weeks, log }),
  );
  report("collect", result);
}

async function agentVenues(args: string[]): Promise<void> {
  const dryRun = args.includes("--dry-run");
  const ids = args.filter((a) => a !== "--dry-run");
  if (ids.some((id) => id.startsWith("-") || !AGENT_VENUES.some((v) => v.venueId === id))) throw new UsageError();
  const venues = ids.length > 0 ? AGENT_VENUES.filter((v) => ids.includes(v.venueId)) : AGENT_VENUES;
  const crawlServer = process.env.CRAWL_MCP_SERVER || DEFAULT_CRAWL_SERVER;
  // A dry run still reads known events from the writer replica when the hub is configured.
  const result = await withWriter(dryRun && !process.env.EVENTS_SYNC_URL, (writer) =>
    runAgentVenues({ venues, runAgent: agyRunner({ crawlServer }), writer, crawlServer, log, dryRun }),
  );
  report("agent-venues", result);
}

async function serve(): Promise<void> {
  const dataDir = process.env.EVENTS_DATA_DIR || stateDir();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const hubUrl = process.env.EVENTS_HUB_URL || "http://127.0.0.1:8792";
  const publicAt = parseListen(process.env.EVENTS_PUBLIC_LISTEN || "127.0.0.1:8790", "EVENTS_PUBLIC_LISTEN");
  const syncAt = parseListen(process.env.EVENTS_SYNC_LISTEN || "127.0.0.1:8791", "EVENTS_SYNC_LISTEN");
  if (syncAt.host === publicAt.host && syncAt.port === publicAt.port) throw new Error("the two listeners need different addresses");
  const pullIntervalMs = Number(process.env.EVENTS_PULL_INTERVAL_MS || 300_000);
  if (!Number.isInteger(pullIntervalMs) || pullIntervalMs < 10_000) throw new Error("EVENTS_PULL_INTERVAL_MS must be at least 10000");

  const syncToken = readTokenFile("EVENTS_SYNC_TOKEN_FILE", "sync-token");
  const reader = new ReplicaReader({ path: join(dataDir, "replica.db"), hubUrl, pullIntervalMs });
  const app = createApp({ source: reader, syncToken, hubUrl });
  const running = await startServers(app, publicAt, syncAt);
  log(`serve: page on ${publicAt.host}:${publicAt.port}, sync proxy on ${syncAt.host}:${syncAt.port} -> ${hubUrl}, replica in ${dataDir}`);
  // The listeners are up at once; the page shows an empty calendar until the first open succeeds.
  void reader.start().then(async () => {
    const h = await reader.health();
    log(`serve: replica ready (schema ${h.schemaVersion}, ${h.eventCount} events, generated ${h.generatedAt ?? "never"})`);
  });

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`serve: ${signal}, shutting down`);
    const force = setTimeout(() => process.exit(1), 5_000);
    force.unref();
    await running.close();
    await reader.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (command === "collect") return collect(args);
  if (command === "agent-venues") return agentVenues(args);
  if (command === "serve" && args.length === 0) return serve();
  throw new UsageError();
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError) {
    console.error(USAGE);
    process.exit(2);
  }
  // The sync engine's messages can be long; the first 500 characters say what failed.
  console.error(`lancaster-events FAILED: ${String((error as Error).message).slice(0, 500)}`);
  process.exit(1);
});

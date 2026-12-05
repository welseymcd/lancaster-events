// The calendar app's read-only replica: pulls from the hub on start and on an interval, and serves
// reads from its local file. A failed pull is logged and the last good data keeps being served.

import { connect } from "@tursodatabase/sync";
import { readableSchema, type SqlDb } from "./schema.ts";
import { eventsBetween, meta, venues, type CalendarEvent, type SnapshotMeta, type StoredVenue } from "./store.ts";

export interface CalendarData {
  generatedAt: string | null;
  venues: StoredVenue[];
  events: CalendarEvent[];
}

export interface Health {
  status: "ok" | "stale" | "starting";
  lastPullAt: string | null;
  lastPullError: string | null;
  schemaVersion: number;
  generatedAt: string | null;
  eventCount: number;
}

/** What the public listener reads. */
export interface CalendarSource {
  data(from: string, to: string): Promise<CalendarData>;
  health(): Promise<Health>;
}

export interface ReaderOptions {
  path: string;
  hubUrl: string;
  pullIntervalMs: number;
  log?: (line: string) => void;
  now?: () => Date;
  /** Retry delay while the very first open (bootstrap) fails. */
  openRetryMs?: number;
}

const EMPTY: CalendarData = { generatedAt: null, venues: [], events: [] };

function short(error: unknown): string {
  return String((error as Error)?.message ?? error).replace(/\s+/g, " ").slice(0, 300);
}

export class ReplicaReader implements CalendarSource {
  #db: SqlDb | null = null;
  #schema = 0;
  #lastPullAt: Date | null = null;
  #lastPullError: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #pulling: Promise<void> | null = null;
  readonly #opts: Required<Omit<ReaderOptions, "log" | "now">> & Pick<ReaderOptions, "log" | "now">;

  constructor(opts: ReaderOptions) {
    this.#opts = { openRetryMs: 5_000, ...opts };
  }

  #log(line: string): void {
    (this.#opts.log ?? console.log)(line);
  }

  #now(): Date {
    return this.#opts.now?.() ?? new Date();
  }

  /** Open the replica (retrying while the hub is unreachable on first bootstrap), then start pulling. */
  async start(): Promise<void> {
    while (!this.#stopped && !this.#db) {
      try {
        this.#db = await connect({ path: this.#opts.path, url: this.#opts.hubUrl, clientName: "events-calendar" });
      } catch (error) {
        this.#lastPullError = short(error);
        this.#log(`events: cannot open replica (${this.#lastPullError}); retrying in ${this.#opts.openRetryMs} ms`);
        await new Promise((r) => setTimeout(r, this.#opts.openRetryMs));
      }
    }
    if (this.#stopped) return;
    // Serve what the replica already holds, even if the hub is down and the first pull fails.
    try {
      this.#schema = await readableSchema(this.#db!);
    } catch (error) {
      this.#log(`events: cannot read the replica schema: ${short(error)}`);
    }
    await this.pull();
    this.#schedule();
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      void this.pull().finally(() => this.#schedule());
    }, this.#opts.pullIntervalMs);
    this.#timer.unref();
  }

  /** One pull; never throws. Concurrent callers share the pull in flight. */
  pull(): Promise<void> {
    if (!this.#db) return Promise.resolve();
    this.#pulling ??= (async () => {
      const db = this.#db!;
      try {
        await db.pull();
        this.#schema = await readableSchema(db);
        this.#lastPullAt = this.#now();
        this.#lastPullError = null;
      } catch (error) {
        this.#lastPullError = short(error);
        this.#log(`events: pull failed, serving the last good data: ${this.#lastPullError}`);
      } finally {
        this.#pulling = null;
      }
    })();
    return this.#pulling;
  }

  async data(from: string, to: string): Promise<CalendarData> {
    const db = this.#db;
    if (!db || this.#schema === 0) return EMPTY;
    const m = await meta(db);
    return { generatedAt: m?.generatedAt ?? null, venues: await venues(db), events: await eventsBetween(db, from, to, this.#schema) };
  }

  async health(): Promise<Health> {
    const db = this.#db;
    let m: SnapshotMeta | null = null;
    if (db && this.#schema > 0) m = await meta(db);
    const staleAfterMs = this.#opts.pullIntervalMs * 3;
    const status: Health["status"] = !db
      ? "starting"
      : !this.#lastPullAt || this.#now().getTime() - this.#lastPullAt.getTime() > staleAfterMs
        ? "stale"
        : "ok";
    return {
      status,
      lastPullAt: this.#lastPullAt?.toISOString() ?? null,
      lastPullError: this.#lastPullError,
      schemaVersion: this.#schema,
      generatedAt: m?.generatedAt ?? null,
      eventCount: m?.eventCount ?? 0,
    };
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#pulling;
    await this.#db?.close();
    this.#db = null;
  }
}

// The writer replica: the only client that ever push()es to the hub. One process at a time.

import { connect } from "@tursodatabase/sync";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrate, schemaVersion, type SqlDb } from "./schema.ts";
import { replaceVenues, storedVenueEvents, type ReplaceResult } from "./store.ts";
import type { Snapshot, SnapshotEvent } from "./snapshot.ts";

/** The writer replica, as the pipeline uses it (openWriter makes a real one; tests pass a fake). */
export interface Writer {
  pull(): Promise<void>;
  /** Migrate if needed, then replace the snapshot's venues on its range in one transaction. */
  replace(snapshot: Snapshot): Promise<ReplaceResult>;
  /** One venue's stored events on from..to (empty on a replica that has never synced a schema). */
  stored(venueId: string, from: string, to: string): Promise<SnapshotEvent[]>;
  push(): Promise<void>;
}

export interface OpenWriterOptions {
  path: string;
  url: string;
  authToken: string;
  fetch?: typeof fetch;
}

/** A Writer over an open database (a sync replica, or a local one in tests). */
export function writerFor(db: SqlDb): Writer {
  return {
    pull: async () => {
      await db.pull();
    },
    replace: async (snapshot) => {
      await migrate(db);
      return replaceVenues(db, snapshot);
    },
    stored: async (venueId, from, to) => {
      if ((await schemaVersion(db)) === 0) return [];
      await migrate(db);
      return storedVenueEvents(db, venueId, from, to);
    },
    push: () => db.push(),
  };
}

export async function openWriter(opts: OpenWriterOptions): Promise<Writer & { close(): Promise<void> }> {
  mkdirSync(dirname(opts.path), { recursive: true, mode: 0o700 });
  const db = await connect({
    path: opts.path,
    url: opts.url,
    authToken: opts.authToken,
    clientName: "lancaster-events-writer",
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  return { ...writerFor(db), close: () => db.close() };
}

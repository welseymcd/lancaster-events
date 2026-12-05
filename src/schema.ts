// The events database schema, shared by both replicas.
//
// Only the writer (the collector process) runs migrate(): its DDL travels to the hub with its first push,
// and every reader gets it by pull. Readers never run DDL, because a reader never pushes and local
// changes would stay pending in its replica forever. A reader checks the version with
// schemaVersion() after each pull and refuses to serve a schema newer than it understands.

// History: 1 = venues, events, meta. 2 = seat counts on events (nullable columns added in place).
export const SCHEMA_VERSION = 2;

import type { connect } from "@tursodatabase/sync";

/** A Turso sync replica, or a local-only database opened the same way (tests). */
export type SqlDb = Awaited<ReturnType<typeof connect>>;

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE IF NOT EXISTS venues (
      venue_id TEXT PRIMARY KEY,
      venue_name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      venue_id TEXT NOT NULL,
      event_date TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      start_time TEXT,
      end_time TEXT,
      all_day INTEGER NOT NULL,
      category TEXT,
      status TEXT NOT NULL,
      url TEXT,
      PRIMARY KEY (venue_id, event_date, external_id)
    );
    CREATE INDEX IF NOT EXISTS events_by_date ON events (event_date);
    CREATE TABLE IF NOT EXISTS meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generated_at TEXT NOT NULL,
      range_start TEXT NOT NULL,
      range_end TEXT NOT NULL,
      event_count INTEGER NOT NULL
    );
  `,
  // Added columns default to NULL, so every v1 row stays valid and reads as "no seat data" until the
  // writer's next replace fills it in. Plain ADD COLUMN: no table rebuild, so the change that syncs
  // is the schema change plus the rows the replace actually touches.
  2: `
    ALTER TABLE events ADD COLUMN sold_seats INTEGER;
    ALTER TABLE events ADD COLUMN total_seats INTEGER;
    ALTER TABLE events ADD COLUMN available_seats INTEGER;
    ALTER TABLE events ADD COLUMN capacity_exact INTEGER;
  `,
};

export class SchemaError extends Error {
  override name = "SchemaError";
}

/** The schema version in this database, or 0 when it has none yet (an empty hub). */
export async function schemaVersion(db: SqlDb): Promise<number> {
  const table = (await db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'schema_info'")) as unknown[];
  if (table.length === 0) return 0;
  const rows = (await db.all("SELECT version FROM schema_info WHERE id = 1")) as { version: number }[];
  return rows[0]?.version ?? 0;
}

/** Writer only: bring the database up to SCHEMA_VERSION (tests may stop at an older target). Idempotent. */
export async function migrate(db: SqlDb, target: number = SCHEMA_VERSION): Promise<number> {
  await db.exec("CREATE TABLE IF NOT EXISTS schema_info (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
  let version = await schemaVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new SchemaError(`database schema ${version} is newer than this code (${SCHEMA_VERSION}); upgrade the writer`);
  }
  while (version < target) {
    const next = version + 1;
    const sql = MIGRATIONS[next];
    if (!sql) throw new SchemaError(`no migration to schema ${next}`);
    await db.transactionAsync(async (tx) => {
      await tx.exec(sql);
      await tx.run(
        "INSERT INTO schema_info (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
        [next],
      );
    })();
    version = next;
  }
  return version;
}

/** Reader: is this database readable by this code? 0 = nothing synced yet. Throws on a newer schema. */
export async function readableSchema(db: SqlDb): Promise<number> {
  const version = await schemaVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new SchemaError(`replica schema ${version} is newer than this code (${SCHEMA_VERSION}); upgrade the calendar server`);
  }
  return version;
}

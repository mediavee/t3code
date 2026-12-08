import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

export interface ForkHubDatabaseShape {
  readonly filename: string;
  readonly sql: SqlClient.SqlClient;
}

/**
 * Isolated SQLite database (`fork-hub.sqlite`) for fork-specific persistent state
 * such as bots, layered bot memory, and bot routines. Keeping these tables out of
 * upstream `statev2.sqlite` guarantees clean upstream rebases and rollbacks.
 */
export class ForkHubDatabase extends Context.Service<ForkHubDatabase, ForkHubDatabaseShape>()(
  "t3/forkHub/ForkHubDatabase",
) {}

const SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS fork_hub_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY NOT NULL,
    handle TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    home_project_id TEXT NOT NULL,
    allowed_project_ids_json TEXT NOT NULL DEFAULT '[]',
    default_model_selection_json TEXT,
    runtime_mode TEXT NOT NULL DEFAULT 'full-access',
    memory_provider_json TEXT NOT NULL DEFAULT '{"kind":"builtin"}',
    max_runs_per_day INTEGER NOT NULL DEFAULT 30,
    main_thread_id TEXT,
    main_thread_generation INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bot_documents (
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    previous_content TEXT,
    updated_by TEXT NOT NULL DEFAULT 'user',
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, path)
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS bot_documents_fts USING fts5(
    bot_id UNINDEXED,
    path UNINDEXED,
    title,
    content,
    tokenize = 'unicode61'
  )`,
  `CREATE TRIGGER IF NOT EXISTS bot_documents_ai AFTER INSERT ON bot_documents BEGIN
    INSERT INTO bot_documents_fts(rowid, bot_id, path, title, content)
    VALUES (new.rowid, new.bot_id, new.path, new.title, new.content);
  END`,
  `CREATE TRIGGER IF NOT EXISTS bot_documents_ad AFTER DELETE ON bot_documents BEGIN
    DELETE FROM bot_documents_fts WHERE rowid = old.rowid;
  END`,
  `CREATE TRIGGER IF NOT EXISTS bot_documents_au AFTER UPDATE ON bot_documents BEGIN
    DELETE FROM bot_documents_fts WHERE rowid = old.rowid;
    INSERT INTO bot_documents_fts(rowid, bot_id, path, title, content)
    VALUES (new.rowid, new.bot_id, new.path, new.title, new.content);
  END`,
  `CREATE TABLE IF NOT EXISTS bot_threads (
    thread_id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'main',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bot_threads_bot_id ON bot_threads(bot_id)`,
  `CREATE TABLE IF NOT EXISTS bot_daily_runs (
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    day_utc TEXT NOT NULL,
    run_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bot_id, day_utc)
  )`,
  `CREATE TABLE IF NOT EXISTS bot_routines (
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    playbook_path TEXT NOT NULL,
    name TEXT NOT NULL,
    schedule_json TEXT NOT NULL,
    gate_json TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at TEXT,
    last_run_at TEXT,
    last_run_thread_id TEXT,
    last_gate_hash TEXT,
    last_gate_result TEXT,
    last_gate_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bot_routines_due ON bot_routines(enabled, next_run_at)`,
];

const initializeSchema = Effect.fn("ForkHubDatabase.initializeSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql.unsafe("PRAGMA foreign_keys = ON;");
  yield* sql.unsafe("PRAGMA busy_timeout = 5000;");
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const statement of SCHEMA_STATEMENTS) {
        yield* sql.unsafe(statement);
      }
      yield* sql`
        INSERT INTO fork_hub_meta (key, value)
        VALUES ('schema_version', '1')
        ON CONFLICT(key) DO NOTHING
      `;
    }),
  );
});

export const make = Effect.fn("ForkHubDatabase.make")(function* (filename: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (filename !== ":memory:") {
    yield* fileSystem.makeDirectory(path.dirname(filename), { recursive: true });
  }
  const built = yield* Layer.build(
    NodeSqliteClient.layer({
      filename,
      spanAttributes: { "t3.db": "fork-hub" },
    }),
  );
  const sql = Context.get(built, SqlClient.SqlClient);
  if (filename !== ":memory:") {
    yield* sql.unsafe("PRAGMA journal_mode = WAL;");
    yield* fileSystem.chmod(filename, 0o600).pipe(Effect.ignore);
  }
  yield* initializeSchema(sql);
  return ForkHubDatabase.of({ filename, sql });
});

export const layer = Layer.effect(
  ForkHubDatabase,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* make(path.join(config.stateDir, "fork-hub.sqlite"));
  }),
);

export const layerMemory = Layer.effect(ForkHubDatabase, make(":memory:"));

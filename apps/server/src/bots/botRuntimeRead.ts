import { ThreadId, type BotId, type BotMemoryProviderConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ForkHubDatabaseShape } from "../forkHub/ForkHubDatabase.ts";
import { formatBotRuntimeContext } from "./BotMemoryProvider.ts";

const decodeMemoryProviderKind = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ kind: Schema.Literals(["builtin", "hindsight"]) })),
);

/**
 * Pure read-only queries against `fork-hub.sqlite` used by `RuntimePolicy` and
 * `StorageCleanup` without introducing a dependency cycle back to `BotService`.
 */
export const readBotRuntimeContext = Effect.fn("botRuntimeRead.readBotRuntimeContext")(function* (
  db: ForkHubDatabaseShape,
  threadId: ThreadId,
): Effect.fn.Return<string | undefined> {
  const { sql } = db;
  const rows = yield* sql<{
    bot_id: string;
    handle: string;
    name: string;
    memory_provider_json: string;
  }>`
    SELECT b.id AS bot_id, b.handle, b.name, b.memory_provider_json
    FROM bot_threads bt
    INNER JOIN bots b ON b.id = bt.bot_id
    WHERE bt.thread_id = ${threadId}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const bot = rows[0];
  if (bot === undefined) return undefined;

  const pinnedDocs = yield* sql<{ kind: string; content: string }>`
    SELECT kind, content
    FROM bot_documents
    WHERE bot_id = ${bot.bot_id} AND kind IN ('soul', 'memory_index')
  `.pipe(Effect.orElseSucceed(() => []));
  const pathDocs = yield* sql<{ path: string; kind: string }>`
    SELECT path, kind
    FROM bot_documents
    WHERE bot_id = ${bot.bot_id} AND kind IN ('memory', 'playbook')
    ORDER BY path ASC
    LIMIT 80
  `.pipe(Effect.orElseSucceed(() => []));

  let soul: string | null = null;
  let memoryIndex: string | null = null;
  for (const doc of pinnedDocs) {
    if (doc.kind === "soul") soul = doc.content;
    else if (doc.kind === "memory_index") memoryIndex = doc.content;
  }
  const topicPaths: Array<string> = [];
  const playbookPaths: Array<string> = [];
  for (const doc of pathDocs) {
    if (doc.kind === "memory" && topicPaths.length < 40) topicPaths.push(doc.path);
    else if (doc.kind === "playbook" && playbookPaths.length < 40) playbookPaths.push(doc.path);
  }
  const memoryProviderKind: BotMemoryProviderConfig["kind"] = Option.match(
    decodeMemoryProviderKind(bot.memory_provider_json),
    {
      onNone: () => "builtin",
      onSome: (parsed) => parsed.kind,
    },
  );
  return formatBotRuntimeContext({
    handle: bot.handle,
    name: bot.name,
    soul,
    memoryIndex,
    topicPaths,
    playbookPaths,
    memoryProviderKind,
  });
});

export const readProtectedBotMainThreadIds = Effect.fn(
  "botRuntimeRead.readProtectedBotMainThreadIds",
)(function* (db: ForkHubDatabaseShape): Effect.fn.Return<ReadonlySet<ThreadId>> {
  const rows = yield* db.sql<{ main_thread_id: string }>`
    SELECT main_thread_id
    FROM bots
    WHERE archived_at IS NULL AND main_thread_id IS NOT NULL
  `.pipe(Effect.orElseSucceed(() => []));
  return new Set(rows.map((row) => ThreadId.make(row.main_thread_id)));
});

export const readBotIdForThread = Effect.fn("botRuntimeRead.readBotIdForThread")(function* (
  db: ForkHubDatabaseShape,
  threadId: ThreadId,
): Effect.fn.Return<BotId | undefined> {
  const rows = yield* db.sql<{ bot_id: string }>`
    SELECT bot_id FROM bot_threads WHERE thread_id = ${threadId} LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const botId = rows[0]?.bot_id;
  return botId === undefined ? undefined : (botId as BotId);
});

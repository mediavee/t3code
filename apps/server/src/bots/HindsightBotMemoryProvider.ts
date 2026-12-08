import type {
  BotDocument,
  BotDocumentPath,
  BotError,
  BotId,
  BotMemoryProviderConfig,
  BotMemorySearchHit,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import type { ForkHubDatabaseShape } from "../forkHub/ForkHubDatabase.ts";
import type { BotMemoryProvider } from "./BotMemoryProvider.ts";
import { makeBuiltinBotMemory } from "./BuiltinBotMemoryProvider.ts";

const HINDSIGHT_TIMEOUT_MS = 5_000;

export const hindsightApiKeySecretName = (botId: BotId): string =>
  `fork-bot-hindsight-key-${botId}`;

interface HindsightRecallResult {
  readonly results?: ReadonlyArray<{
    readonly text?: string;
    readonly content?: string;
    readonly title?: string;
    readonly metadata?: { readonly path?: string; readonly title?: string };
    readonly score?: number;
  }>;
}

const normalizeBaseUrl = (baseUrl: string): string => baseUrl.trim().replace(/\/+$/, "");
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export function makeBotMemoryProvider(input: {
  readonly db: ForkHubDatabaseShape;
  readonly secrets: ServerSecretStore["Service"];
  readonly fetchImpl?: typeof fetch;
}): BotMemoryProvider {
  const builtin = makeBuiltinBotMemory(input.db);
  const fetchFn = input.fetchImpl ?? globalThis.fetch;

  const readApiKey = (botId: BotId) =>
    input.secrets.get(hindsightApiKeySecretName(botId)).pipe(
      Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes).trim())),
      Effect.map((opt) => (Option.isSome(opt) && opt.value.length > 0 ? opt.value : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  const searchHindsight = Effect.fn("HindsightBotMemory.search")(function* (args: {
    readonly botId: BotId;
    readonly baseUrl: string;
    readonly bankId: string;
    readonly query: string;
    readonly limit: number;
  }): Effect.fn.Return<ReadonlyArray<BotMemorySearchHit> | null> {
    const apiKey = yield* readApiKey(args.botId);
    const url = `${normalizeBaseUrl(args.baseUrl)}/v1/default/banks/${encodeURIComponent(args.bankId)}/memories/recall`;
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const timeoutSignal = AbortSignal.timeout(HINDSIGHT_TIMEOUT_MS);
        const combinedSignal = AbortSignal.any([signal, timeoutSignal]);
        const response = await fetchFn(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: encodeJson({
            query: args.query,
            max_tokens: 2_048,
            limit: args.limit,
          }),
          signal: combinedSignal,
        });
        if (!response.ok) return null;
        const json = (await response.json()) as HindsightRecallResult;
        const items = Array.isArray(json.results) ? json.results : [];
        return items.slice(0, args.limit).map((item) => {
          const text = item.text ?? item.content ?? "";
          return {
            source: "hindsight" as const,
            title: item.metadata?.title ?? item.title ?? "Hindsight memory",
            snippet: text.slice(0, 320),
            ...(typeof item.score === "number" ? { score: item.score } : {}),
          } satisfies BotMemorySearchHit;
        });
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
  });

  const retainHindsight = Effect.fn("HindsightBotMemory.retain")(function* (args: {
    readonly botId: BotId;
    readonly baseUrl: string;
    readonly bankId: string;
    readonly path: BotDocumentPath;
    readonly title: string;
    readonly content: string;
  }) {
    const apiKey = yield* readApiKey(args.botId);
    const url = `${normalizeBaseUrl(args.baseUrl)}/v1/default/banks/${encodeURIComponent(args.bankId)}/memories`;
    yield* Effect.tryPromise({
      try: async (signal) => {
        const timeoutSignal = AbortSignal.timeout(HINDSIGHT_TIMEOUT_MS);
        const combinedSignal = AbortSignal.any([signal, timeoutSignal]);
        await fetchFn(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: encodeJson({
            items: [
              {
                content: args.content,
                context: `${args.path}: ${args.title}`,
                metadata: { botId: args.botId, path: args.path, title: args.title },
              },
            ],
          }),
          signal: combinedSignal,
        });
      },
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }).pipe(
      Effect.catch((message) =>
        Effect.logWarning("Hindsight retain failed; local SQLite copy remains authoritative.", {
          botId: args.botId,
          path: args.path,
          cause: message,
        }),
      ),
    );
  });

  return {
    listDocuments: builtin.listDocuments,
    readDocument: builtin.readDocument,
    writeDocument: builtin.writeDocument,
    revertDocument: builtin.revertDocument,
    deleteDocument: builtin.deleteDocument,
    search: Effect.fn("BotMemoryProvider.search")(function* (args: {
      readonly botId: BotId;
      readonly provider: BotMemoryProviderConfig;
      readonly query: string;
      readonly limit: number;
    }): Effect.fn.Return<ReadonlyArray<BotMemorySearchHit>, BotError> {
      const localHits = yield* builtin.searchBuiltin(args.botId, args.query, args.limit);
      if (args.provider.kind !== "hindsight") return localHits;
      const remoteHits = yield* searchHindsight({
        botId: args.botId,
        baseUrl: args.provider.baseUrl,
        bankId: args.provider.bankId,
        query: args.query,
        limit: args.limit,
      });
      if (remoteHits === null || remoteHits.length === 0) return localHits;
      return [...remoteHits, ...localHits].slice(0, args.limit);
    }),
    retain: Effect.fn("BotMemoryProvider.retain")(function* (args: {
      readonly botId: BotId;
      readonly provider: BotMemoryProviderConfig;
      readonly path: BotDocumentPath;
      readonly content: string;
      readonly title?: string | undefined;
      readonly author: "user" | "agent";
      readonly expectedRevision?: number | undefined;
    }): Effect.fn.Return<BotDocument, BotError> {
      const saved = yield* builtin.writeDocument({
        botId: args.botId,
        path: args.path,
        content: args.content,
        title: args.title,
        author: args.author,
        expectedRevision: args.expectedRevision,
      });
      if (args.provider.kind === "hindsight" && saved.kind !== "soul") {
        yield* retainHindsight({
          botId: args.botId,
          baseUrl: args.provider.baseUrl,
          bankId: args.provider.bankId,
          path: saved.path,
          title: saved.title,
          content: saved.content,
        });
      }
      return saved;
    }),
  };
}

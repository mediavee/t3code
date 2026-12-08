import {
  BotDocumentPath,
  isRuntimeModeAbove,
  OrchestratorMcpFailure,
  type BotError,
  type BotId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as BotService from "../../../bots/BotService.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../../../orchestration-v2/DispatchModeLimit.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertTargetWithinLimits, loadCaller, unavailable } from "../../threadAccess.ts";
import { BotsToolkit } from "./tools.ts";

const failMcp = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const mapBotError = (error: BotError) => failMcp("invalid_request", error.message);

const requireBotId = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.botId === undefined) {
    return yield* failMcp(
      "capability_denied",
      "Bot tools are only available inside a bot-owned thread.",
    );
  }
  return { botId: scope.botId as BotId, threadId: scope.thread?.threadId };
});

const requireBotOrLinkedCaller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.botId !== undefined) {
    return {
      botId: scope.botId as BotId,
      threadId: scope.thread?.threadId,
      linkedSender: undefined,
    };
  }
  if (scope.client?.linked === true) {
    return {
      botId: undefined,
      threadId: undefined,
      linkedSender: scope.client.senderThread,
    };
  }
  return yield* failMcp(
    "capability_denied",
    "Bot tools are only available inside a bot-owned thread or via a linked environment.",
  );
});

const decodeBotDocumentPath = Schema.decodeEffect(BotDocumentPath);

const normalizePlaybookPath = (
  slugOrPath: string,
): Effect.Effect<BotDocumentPath, OrchestratorMcpFailure> => {
  const trimmed = slugOrPath.trim();
  const candidate = trimmed.startsWith("playbooks/")
    ? trimmed.endsWith(".md")
      ? trimmed
      : `${trimmed}.md`
    : `playbooks/${trimmed.replace(/\.md$/i, "")}.md`;
  return decodeBotDocumentPath(candidate).pipe(
    Effect.mapError(() =>
      failMcp("invalid_request", `Invalid playbook slug or path: ${slugOrPath}`),
    ),
  );
};

export const layer = McpToolAccess.toLayer(BotsToolkit, {
  bot_memory_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const bots = yield* BotService.BotService;
      const all = yield* bots.listDocuments(botId).pipe(Effect.mapError(mapBotError));
      const documents =
        input.kind === undefined ? all : all.filter((doc) => doc.kind === input.kind);
      return { documents };
    }),
  ),

  bot_memory_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const bots = yield* BotService.BotService;
      const document = yield* bots
        .readDocument({ botId, path: input.path })
        .pipe(Effect.mapError(mapBotError));
      return { document };
    }),
  ),

  bot_memory_write: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const bots = yield* BotService.BotService;
      const document = yield* bots
        .writeDocument(
          {
            botId,
            path: input.path,
            content: input.content,
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.expectedRevision !== undefined
              ? { expectedRevision: input.expectedRevision }
              : {}),
          },
          "agent",
        )
        .pipe(Effect.mapError(mapBotError));
      return { document };
    }),
  ),

  bot_memory_search: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const bots = yield* BotService.BotService;
      const hits = yield* bots
        .searchMemory({
          botId,
          query: input.query,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError(mapBotError));
      return { hits };
    }),
  ),

  bot_trajectory_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const bots = yield* BotService.BotService;
      const hits = yield* bots
        .searchTrajectory({
          botId,
          query: input.query,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError(mapBotError));
      return { hits };
    }),
  ),

  bot_playbook_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const bots = yield* BotService.BotService;
      const docs = yield* bots.listDocuments(botId).pipe(Effect.mapError(mapBotError));
      const prefix = input.prefix?.trim().toLowerCase();
      return {
        playbooks: docs.filter(
          (doc) =>
            doc.kind === "playbook" &&
            (prefix === undefined ||
              prefix.length === 0 ||
              doc.path.toLowerCase().includes(prefix) ||
              doc.title.toLowerCase().includes(prefix)),
        ),
      };
    }),
  ),

  bot_playbook_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const path = yield* normalizePlaybookPath(input.slugOrPath);
      const bots = yield* BotService.BotService;
      const playbook = yield* bots.readDocument({ botId, path }).pipe(Effect.mapError(mapBotError));
      return { playbook };
    }),
  ),

  bot_playbook_save: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const path = yield* normalizePlaybookPath(input.slug);
      const bots = yield* BotService.BotService;
      const playbook = yield* bots
        .writeDocument(
          {
            botId,
            path,
            content: input.content,
            ...(input.title !== undefined ? { title: input.title } : {}),
          },
          "agent",
        )
        .pipe(Effect.mapError(mapBotError));
      return { playbook };
    }),
  ),

  bot_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireBotOrLinkedCaller;
      const bots = yield* BotService.BotService;
      const all = yield* bots.list().pipe(Effect.mapError(mapBotError));
      const filtered =
        input.includeArchived === true ? all : all.filter((bot) => bot.archivedAt === null);
      return {
        bots: filtered.map((bot) => ({
          id: bot.id,
          handle: bot.handle,
          name: bot.name,
          description: bot.description,
          archived: bot.archivedAt !== null,
        })),
      };
    }),
  ),

  bot_send: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const { botId: callerBotId, threadId, linkedSender } = yield* requireBotOrLinkedCaller;
      const caller = yield* loadCaller();
      const bots = yield* BotService.BotService;
      const target = yield* bots.getByHandle(input.handle).pipe(Effect.mapError(mapBotError));
      if (target === null) {
        return yield* failMcp("invalid_request", `No bot found with handle @${input.handle}.`);
      }
      if (callerBotId !== undefined && target.id === callerBotId) {
        return yield* failMcp("invalid_request", "A bot cannot hand off to itself.");
      }
      if (
        isRuntimeModeAbove(target.runtimeMode, caller.limits.runtimeMode) ||
        caller.limits.interactionMode !== "default"
      ) {
        return yield* failMcp(
          "runtime_mode_escalation_denied",
          `Bot @${target.handle} runs in ${target.runtimeMode}/default mode, which exceeds this caller's ${caller.limits.runtimeMode}/${caller.limits.interactionMode} limit.`,
        );
      }
      if (target.mainThreadId !== null) {
        const targetShell = yield* caller.threads
          .getThreadShell(target.mainThreadId)
          .pipe(Effect.mapError(unavailable));
        if (targetShell !== null && targetShell.deletedAt === null) {
          yield* assertTargetWithinLimits(caller.limits, targetShell, caller.scope.client);
        }
      }
      const message =
        linkedSender === undefined
          ? input.message
          : `[Remote handoff from ${linkedSender.title} (${linkedSender.environmentId})]\n\n${input.message}`;
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const result = yield* bots
        .dispatchMessage(
          {
            botId: target.id,
            message,
            ...(threadId !== undefined ? { sourceThreadId: threadId } : {}),
          },
          "agent",
        )
        .pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.mapError(mapBotError),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail(
                refusal === undefined
                  ? error
                  : failMcp(
                      refusal.mode === "runtime"
                        ? "runtime_mode_escalation_denied"
                        : "interaction_mode_escalation_denied",
                      `Target bot thread ${refusal.threadId} runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's limit.`,
                    ),
              ),
            ),
          ),
        );
      return {
        botId: result.botId,
        threadId: result.threadId,
        runsToday: result.runsToday,
      };
    }),
  ),

  bot_workflow_start: McpToolAccess.writesOwnerWork("start workflow runs", (input) =>
    Effect.gen(function* () {
      const { botId } = yield* requireBotId;
      const bots = yield* BotService.BotService;
      const bot = yield* bots.get(botId).pipe(Effect.mapError(mapBotError));
      if (bot.archivedAt !== null) {
        return yield* failMcp("capability_denied", `Bot @${bot.handle} is archived.`);
      }
      const workflows = yield* Workflows.Workflows;
      const started = yield* workflows
        .start(input.workflow, input.input === undefined ? {} : input.input, {
          idempotencyKey: input.idempotencyKey,
        })
        .pipe(Effect.mapError((error) => failMcp("invalid_request", error.message)));
      return { runId: started.runId, workflow: input.workflow };
    }),
  ),
});

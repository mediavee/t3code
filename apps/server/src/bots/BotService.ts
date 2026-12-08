// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  BOT_DEFAULT_MAX_RUNS_PER_DAY,
  BotArchivedError,
  BotDailyCapError,
  BotDocumentPath,
  BotHandleConflictError,
  BotId,
  BotNotFoundError,
  BotOperationError,
  BotRoutineId,
  BotValidationError,
  CommandId,
  IsoDateTime,
  managedPolicyDeniedMessage,
  MessageId,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ScheduledTaskGate,
  ScheduledTaskSchedule,
  ThreadId,
  type BotCreateInput,
  type BotDispatchMessageInput,
  type BotDocument,
  type BotDocumentAuthor,
  type BotDocumentReadInput,
  type BotDocumentRef,
  type BotDocumentWriteInput,
  type BotEnsureMainThreadResult,
  type BotError,
  type BotMemoryProviderConfig,
  type BotMemorySearchHit,
  type BotRecord,
  type BotRoutine,
  type BotRoutineGateResult,
  type BotRoutineToggleInput,
  type BotRoutineUpsertInput,
  type BotRunPlaybookInput,
  type BotRunResult,
  type BotSearchMemoryInput,
  type BotSetArchivedInput,
  type BotSnapshot,
  type BotStreamEvent,
  type BotTemplate,
  type BotTrajectoryHit,
  type BotUpdateInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ForkHubDatabase from "../forkHub/ForkHubDatabase.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { formatBotRuntimeContext } from "./BotMemoryProvider.ts";
import { BOT_TEMPLATES } from "./BotTemplates.ts";
import { hindsightApiKeySecretName, makeBotMemoryProvider } from "./HindsightBotMemoryProvider.ts";

interface BotRow {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly description: string;
  readonly home_project_id: string;
  readonly allowed_project_ids_json: string;
  readonly default_model_selection_json: string | null;
  readonly runtime_mode: string;
  readonly memory_provider_json: string;
  readonly max_runs_per_day: number;
  readonly main_thread_id: string | null;
  readonly main_thread_generation: number;
  readonly main_thread_confirmed: number;
  readonly archived_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface BotRoutineRow {
  readonly id: string;
  readonly bot_id: string;
  readonly playbook_path: string;
  readonly name: string;
  readonly schedule_json: string;
  readonly gate_json: string | null;
  readonly enabled: number;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_thread_id: string | null;
  readonly last_gate_hash: string | null;
  readonly last_gate_result: string | null;
  readonly last_gate_error: string | null;
  readonly claimed_due_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeProjectIdsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectId)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const decodeMemoryProviderJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("builtin") }),
      Schema.Struct({
        kind: Schema.Literal("hindsight"),
        baseUrl: Schema.String,
        bankId: Schema.String,
      }),
    ]),
  ),
);
const decodeScheduleJson = Schema.decodeUnknownOption(Schema.fromJsonString(ScheduledTaskSchedule));
const decodeGateJson = Schema.decodeUnknownOption(Schema.fromJsonString(ScheduledTaskGate));
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const utcDayKey = (now: DateTime.Utc): string => DateTime.formatIso(now).slice(0, 10);

const mapSqlError = (operation: string) => (cause: unknown) =>
  new BotOperationError({
    operation,
    detail:
      cause instanceof Error &&
      cause.message.length > 0 &&
      !cause.message.toLowerCase().includes("sqlite") &&
      !cause.message.toLowerCase().includes("sql")
        ? cause.message
        : `Bot operation ${operation} failed.`,
  });

const isUniqueConstraintError = (cause: unknown): boolean => {
  const queue: Array<unknown> = [cause];
  const seen = new Set<unknown>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === null || current === undefined || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === "string") {
      if (
        current.includes("UNIQUE constraint failed") ||
        current.includes("SQLITE_CONSTRAINT_UNIQUE")
      ) {
        return true;
      }
      continue;
    }
    if (typeof current === "object") {
      const record = current as Record<string, unknown>;
      if (record._tag === "UniqueConstraintError" || record.code === "ERR_SQLITE_ERROR") {
        const msg = typeof record.message === "string" ? record.message : "";
        if (record._tag === "UniqueConstraintError" || msg.includes("UNIQUE constraint failed")) {
          return true;
        }
      }
      if (typeof record.message === "string") queue.push(record.message);
      if ("cause" in record) queue.push(record.cause);
      if ("reason" in record) queue.push(record.reason);
    }
  }
  return false;
};

function computeRoutineNextRunIso(
  schedule: ScheduledTaskSchedule,
  enabled: boolean,
  botArchived: boolean,
  from: DateTime.DateTime = DateTime.nowUnsafe(),
): IsoDateTime | null {
  if (!enabled || botArchived) return null;
  const next = nextScheduledRunAt(schedule, from);
  return next === null ? null : (DateTime.formatIso(next) as IsoDateTime);
}

export function decodeBotRoutineRow(row: BotRoutineRow): BotRoutine | null {
  const scheduleOpt = decodeScheduleJson(row.schedule_json);
  if (Option.isNone(scheduleOpt)) return null;
  const gateOpt = row.gate_json === null ? Option.none() : decodeGateJson(row.gate_json);
  return {
    id: BotRoutineId.make(row.id),
    botId: BotId.make(row.bot_id),
    playbookPath: row.playbook_path as BotDocumentPath,
    name: row.name,
    schedule: scheduleOpt.value,
    ...(Option.isSome(gateOpt) ? { gate: gateOpt.value } : {}),
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at as IsoDateTime | null,
    lastRunAt: row.last_run_at as IsoDateTime | null,
    lastRunThreadId: row.last_run_thread_id === null ? null : ThreadId.make(row.last_run_thread_id),
    lastGateResult: row.last_gate_result as BotRoutineGateResult | null,
    lastGateError: row.last_gate_error,
    createdAt: row.created_at as IsoDateTime,
    updatedAt: row.updated_at as IsoDateTime,
  };
}

export interface BotServiceShape {
  readonly subscribe: () => Stream.Stream<BotStreamEvent, BotError>;
  readonly snapshot: () => Effect.Effect<BotSnapshot, BotError>;
  readonly list: () => Effect.Effect<ReadonlyArray<BotRecord>, BotError>;
  readonly get: (botId: BotId) => Effect.Effect<BotRecord, BotError>;
  readonly getByHandle: (handle: string) => Effect.Effect<BotRecord | null, BotError>;
  readonly create: (input: BotCreateInput) => Effect.Effect<BotRecord, BotError>;
  readonly update: (input: BotUpdateInput) => Effect.Effect<BotRecord, BotError>;
  readonly setArchived: (input: BotSetArchivedInput) => Effect.Effect<BotRecord, BotError>;
  readonly delete: (botId: BotId) => Effect.Effect<boolean, BotError>;
  readonly ensureMainThread: (botId: BotId) => Effect.Effect<BotEnsureMainThreadResult, BotError>;
  readonly listDocuments: (botId: BotId) => Effect.Effect<ReadonlyArray<BotDocumentRef>, BotError>;
  readonly readDocument: (
    input: BotDocumentReadInput,
  ) => Effect.Effect<BotDocument | null, BotError>;
  readonly writeDocument: (
    input: BotDocumentWriteInput,
    author?: BotDocumentAuthor,
  ) => Effect.Effect<BotDocument, BotError>;
  readonly revertDocument: (input: BotDocumentReadInput) => Effect.Effect<BotDocument, BotError>;
  readonly deleteDocument: (input: BotDocumentReadInput) => Effect.Effect<boolean, BotError>;
  readonly searchMemory: (
    input: BotSearchMemoryInput,
  ) => Effect.Effect<ReadonlyArray<BotMemorySearchHit>, BotError>;
  readonly searchTrajectory: (input: {
    readonly botId: BotId;
    readonly query: string;
    readonly limit?: number | undefined;
  }) => Effect.Effect<ReadonlyArray<BotTrajectoryHit>, BotError>;
  readonly listRoutines: (botId: BotId) => Effect.Effect<ReadonlyArray<BotRoutine>, BotError>;
  readonly upsertRoutine: (input: BotRoutineUpsertInput) => Effect.Effect<BotRoutine, BotError>;
  readonly toggleRoutine: (input: BotRoutineToggleInput) => Effect.Effect<BotRoutine, BotError>;
  readonly deleteRoutine: (routineId: BotRoutineId) => Effect.Effect<boolean, BotError>;
  readonly runPlaybook: (input: BotRunPlaybookInput) => Effect.Effect<BotRunResult, BotError>;
  readonly runRoutineNow: (routineId: BotRoutineId) => Effect.Effect<BotRunResult, BotError>;
  readonly dispatchMessage: (
    input: BotDispatchMessageInput,
    createdBy?: "user" | "agent",
  ) => Effect.Effect<BotRunResult, BotError>;
  readonly releaseStaleRoutineClaims: () => Effect.Effect<void, BotError>;
  readonly releaseRoutineClaim: (routineId: BotRoutineId) => Effect.Effect<void, BotError>;
  readonly listTemplates: () => Effect.Effect<ReadonlyArray<BotTemplate>>;
  readonly resolveBotForThread: (threadId: ThreadId) => Effect.Effect<BotRecord | null>;
  readonly buildBotRuntimeContext: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  readonly listProtectedMainThreadIds: () => Effect.Effect<ReadonlySet<ThreadId>>;
  readonly executeScheduledRoutine: (
    routine: BotRoutine,
    gateResult: {
      readonly dueAt: IsoDateTime;
      readonly expectedUpdatedAt: IsoDateTime;
      readonly gateHash: string | null;
      readonly gateOutput?: string | undefined;
    },
  ) => Effect.Effect<BotRunResult, BotError>;
  readonly recordRoutineGateOutcome: (input: {
    readonly routineId: BotRoutineId;
    readonly expectedUpdatedAt?: IsoDateTime | undefined;
    readonly nextRunAt: IsoDateTime | null;
    readonly gateHash: string | null;
    readonly gateResult: BotRoutineGateResult;
    readonly gateError: string | null;
  }) => Effect.Effect<void, BotError>;
}

export class BotService extends Context.Service<BotService, BotServiceShape>()(
  "t3/bots/BotService",
) {}

export const make = Effect.fn("BotService.make")(function* (options?: {
  readonly fetchImpl?: typeof fetch;
}) {
  const db = yield* ForkHubDatabase.ForkHubDatabase;
  const random = yield* SecureRandom.SecureRandom;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const gatePolicyOrganization = Option.isSome(managedPolicyOpt)
    ? ManagedPolicy.deniedBy(managedPolicyOpt.value, "taskGates")
    : undefined;
  const gatePolicyBlock =
    gatePolicyOrganization === undefined
      ? undefined
      : managedPolicyDeniedMessage(gatePolicyOrganization, "scheduled task gate commands");

  const { sql } = db;
  const memory = makeBotMemoryProvider({
    db,
    secrets,
    ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  let streamRevision = 0;
  const pubsub = yield* PubSub.unbounded<{
    readonly revision: number;
    readonly event: BotStreamEvent;
  }>();
  const mainThreadLock = yield* Semaphore.make(1);

  const publish = (event: BotStreamEvent) => {
    streamRevision += 1;
    return PubSub.publish(pubsub, { revision: streamRevision, event }).pipe(Effect.asVoid);
  };

  const nextUuid = () => random.uuidV4().pipe(Effect.mapError(mapSqlError("uuidV4")));

  const nowIso = (): Effect.Effect<IsoDateTime> =>
    DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(now) as IsoDateTime));

  const readRunsToday = (botId: BotId): Effect.Effect<number, BotError> =>
    DateTime.now.pipe(
      Effect.flatMap(
        (now) =>
          sql<{ run_count: number }>`
            SELECT run_count
            FROM bot_daily_runs
            WHERE bot_id = ${botId} AND day_utc = ${utcDayKey(now)}
          `,
      ),
      Effect.map((rows) => rows[0]?.run_count ?? 0),
      Effect.mapError(mapSqlError("readRunsToday")),
    );

  const hasHindsightKey = (botId: BotId): Effect.Effect<boolean> =>
    secrets.get(hindsightApiKeySecretName(botId)).pipe(
      Effect.map((opt) => Option.isSome(opt) && opt.value.byteLength > 0),
      Effect.orElseSucceed(() => false),
    );

  const hydrateBot = Effect.fn("BotService.hydrateBot")(function* (
    row: BotRow,
  ): Effect.fn.Return<BotRecord, BotError> {
    const botId = BotId.make(row.id);
    const runsToday = yield* readRunsToday(botId);
    const hasKey = yield* hasHindsightKey(botId);
    const allowedProjectIds = Option.getOrElse(
      decodeProjectIdsJson(row.allowed_project_ids_json),
      () => [] as ReadonlyArray<ProjectId>,
    );
    const defaultModelSelection =
      row.default_model_selection_json === null
        ? null
        : Option.getOrNull(decodeModelSelectionJson(row.default_model_selection_json));
    const memoryProvider: BotMemoryProviderConfig = Option.getOrElse(
      decodeMemoryProviderJson(row.memory_provider_json),
      () => ({ kind: "builtin" as const }),
    );
    const runtimeMode = Option.getOrElse(
      decodeRuntimeMode(row.runtime_mode),
      () => "approval-required" as const,
    );
    return {
      id: botId,
      handle: row.handle,
      name: row.name,
      description: row.description,
      homeProjectId: ProjectId.make(row.home_project_id),
      allowedProjectIds,
      defaultModelSelection,
      runtimeMode,
      memoryProvider,
      hasHindsightApiKey: hasKey,
      maxRunsPerDay: row.max_runs_per_day,
      runsToday,
      mainThreadId:
        row.main_thread_id !== null && row.main_thread_confirmed === 1
          ? ThreadId.make(row.main_thread_id)
          : null,
      archivedAt: row.archived_at as IsoDateTime | null,
      createdAt: row.created_at as IsoDateTime,
      updatedAt: row.updated_at as IsoDateTime,
    };
  });

  const getBotRow = (botId: BotId) =>
    sql<BotRow>`SELECT * FROM bots WHERE id = ${botId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(mapSqlError("getBotRow")),
    );

  const get = Effect.fn("BotService.get")(function* (botId: BotId) {
    const row = yield* getBotRow(botId);
    if (row === null) return yield* new BotNotFoundError({ botId });
    return yield* hydrateBot(row);
  });

  const getByHandle = Effect.fn("BotService.getByHandle")(function* (handle: string) {
    const normalized = handle.trim().toLowerCase().replace(/^@/, "");
    if (normalized.length === 0) return null;
    const rows = yield* sql<BotRow>`SELECT * FROM bots WHERE handle = ${normalized}`.pipe(
      Effect.mapError(mapSqlError("getByHandle")),
    );
    const row = rows[0];
    return row === undefined ? null : yield* hydrateBot(row);
  });

  const list = Effect.fn("BotService.list")(function* () {
    const rows = yield* sql<BotRow>`
        SELECT * FROM bots
        ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END, LOWER(name) ASC, created_at ASC
      `.pipe(Effect.mapError(mapSqlError("list")));
    const bots: Array<BotRecord> = [];
    for (const row of rows) {
      bots.push(yield* hydrateBot(row));
    }
    return bots;
  });

  const listAllRoutines = Effect.fn("BotService.listAllRoutines")(function* () {
    const rows = yield* sql<BotRoutineRow>`
        SELECT * FROM bot_routines ORDER BY created_at ASC
      `.pipe(Effect.mapError(mapSqlError("listAllRoutines")));
    const result: Array<BotRoutine> = [];
    for (const row of rows) {
      const decoded = decodeBotRoutineRow(row);
      if (decoded !== null) result.push(decoded);
    }
    return result;
  });

  const listThreadOwners = Effect.fn("BotService.listThreadOwners")(function* () {
    // Bound snapshot wire size: always include active main threads plus the 200 most recent run threads.
    const rows = yield* sql<{ thread_id: string; bot_id: string }>`
        SELECT main_thread_id AS thread_id, id AS bot_id
        FROM bots
        WHERE main_thread_id IS NOT NULL AND main_thread_confirmed = 1
        UNION
        SELECT thread_id, bot_id FROM (
          SELECT thread_id, bot_id FROM bot_threads ORDER BY created_at DESC LIMIT 200
        )
      `.pipe(Effect.mapError(mapSqlError("listThreadOwners")));
    const owners: Record<string, BotId> = {};
    for (const row of rows) {
      owners[row.thread_id] = BotId.make(row.bot_id);
    }
    return owners;
  });

  const snapshot = Effect.fn("BotService.snapshot")(function* (): Effect.fn.Return<
    BotSnapshot,
    BotError
  > {
    const bots = yield* list();
    const routines = yield* listAllRoutines();
    const threadOwners = yield* listThreadOwners();
    return { bots, routines, threadOwners };
  });

  const subscribe = (): Stream.Stream<BotStreamEvent, BotError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(pubsub);
        const snapshotRevision = streamRevision;
        const initial = yield* snapshot();
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((envelope) => envelope.revision > snapshotRevision),
          Stream.map((envelope) => envelope.event),
        );
        return Stream.concat(
          Stream.make({ type: "snapshot", snapshot: initial } satisfies BotStreamEvent),
          live,
        );
      }),
    );

  const resolveFallbackModelSelection = Effect.fn("BotService.resolveFallbackModelSelection")(
    function* (preferred: ModelSelection | null): Effect.fn.Return<ModelSelection, BotError> {
      if (preferred !== null) return preferred;
      const available = yield* providers.getProviders.pipe(
        Effect.mapError(mapSqlError("getProviders")),
      );
      const usable = available.find((provider) => provider.models.length > 0);
      const firstModel = usable?.models[0];
      if (usable === undefined || firstModel === undefined) {
        return yield* new BotValidationError({
          detail: "No usable provider model is configured on this environment.",
        });
      }
      return {
        instanceId: usable.instanceId,
        model: firstModel.slug,
      };
    },
  );

  const refundDailyRun = (botId: BotId, day: string) =>
    sql`
      UPDATE bot_daily_runs
      SET run_count = CASE WHEN run_count > 0 THEN run_count - 1 ELSE 0 END
      WHERE bot_id = ${botId} AND day_utc = ${day}
    `.pipe(Effect.ignore);

  const assertProjectAllowed = (
    bot: BotRecord,
    projectId: ProjectId,
  ): Effect.Effect<void, BotValidationError> => {
    if (projectId === bot.homeProjectId || bot.allowedProjectIds.includes(projectId)) {
      return Effect.void;
    }
    return Effect.fail(
      new BotValidationError({
        detail: `Project ${projectId} is not in @${bot.handle}'s allowed projects.`,
      }),
    );
  };

  const consumeDailyRun = Effect.fn("BotService.consumeDailyRun")(function* (
    botId: BotId,
  ): Effect.fn.Return<
    { readonly bot: BotRecord; readonly runsToday: number; readonly day: string },
    BotError
  > {
    const day = utcDayKey(yield* DateTime.now);
    const outcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<BotRow>`SELECT * FROM bots WHERE id = ${botId}`;
          const row = rows[0];
          if (row === undefined) {
            return { status: "not_found" as const };
          }
          if (row.archived_at !== null) {
            return { status: "archived" as const, handle: row.handle };
          }
          const countRows = yield* sql<{ run_count: number }>`
              SELECT run_count FROM bot_daily_runs
              WHERE bot_id = ${botId} AND day_utc = ${day}
            `;
          const currentCount = countRows[0]?.run_count ?? 0;
          if (currentCount >= row.max_runs_per_day) {
            return {
              status: "cap_reached" as const,
              handle: row.handle,
              maxRunsPerDay: row.max_runs_per_day,
            };
          }
          const nextCount = currentCount + 1;
          yield* sql`
              INSERT INTO bot_daily_runs (bot_id, day_utc, run_count)
              VALUES (${botId}, ${day}, ${nextCount})
              ON CONFLICT(bot_id, day_utc) DO UPDATE SET run_count = ${nextCount}
            `;
          return { status: "ok" as const, row, runsToday: nextCount };
        }),
      )
      .pipe(Effect.mapError(mapSqlError("consumeDailyRun")));

    if (outcome.status === "not_found") {
      return yield* new BotNotFoundError({ botId });
    }
    if (outcome.status === "archived") {
      return yield* new BotArchivedError({ botId, handle: outcome.handle });
    }
    if (outcome.status === "cap_reached") {
      return yield* new BotDailyCapError({
        botId,
        handle: outcome.handle,
        maxRunsPerDay: outcome.maxRunsPerDay,
      });
    }
    const bot = yield* hydrateBot(outcome.row);
    yield* publish({ type: "botUpserted", bot });
    return { bot, runsToday: outcome.runsToday, day };
  });

  const create = Effect.fn("BotService.create")(function* (
    input: BotCreateInput,
  ): Effect.fn.Return<BotRecord, BotError> {
    const template =
      input.templateId === undefined
        ? undefined
        : BOT_TEMPLATES.find((entry) => entry.id === input.templateId);
    const botId = BotId.make(`bot_${(yield* nextUuid()).replaceAll("-", "").slice(0, 16)}`);
    const now = yield* nowIso();
    const memoryProvider: BotMemoryProviderConfig = input.memoryProvider ?? { kind: "builtin" };
    const allowedProjects = Array.from(
      new Set<ProjectId>([input.homeProjectId, ...(input.allowedProjectIds ?? [])]),
    );
    const description = (input.description ?? template?.description ?? "").trim();
    const maxRunsPerDay = input.maxRunsPerDay ?? BOT_DEFAULT_MAX_RUNS_PER_DAY;
    const runtimeMode = input.runtimeMode ?? "full-access";
    const soulContent =
      input.soul?.trim() ||
      template?.soul ||
      `# ${input.name}\n\nYou are @${input.handle}, a persistent engineering assistant.\n`;
    const memoryIndexContent = `# Memory Index\n\nKeep concise pointers to durable topic files under \`memory/<topic>.md\`.\n`;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
              INSERT INTO bots (
                id, handle, name, description, home_project_id, allowed_project_ids_json,
                default_model_selection_json, runtime_mode, memory_provider_json,
                max_runs_per_day, main_thread_id, main_thread_generation, archived_at,
                created_at, updated_at
              ) VALUES (
                ${botId},
                ${input.handle},
                ${input.name},
                ${description},
                ${input.homeProjectId},
                ${encodeJson(allowedProjects)},
                ${input.defaultModelSelection ? encodeJson(input.defaultModelSelection) : null},
                ${runtimeMode},
                ${encodeJson(memoryProvider)},
                ${maxRunsPerDay},
                ${null},
                ${0},
                ${null},
                ${now},
                ${now}
              )
            `;
          yield* sql`
              INSERT INTO bot_documents (
                bot_id, path, kind, title, content, previous_content, updated_by, revision, updated_at
              ) VALUES
                (${botId}, 'SOUL.md', 'soul', 'Soul', ${soulContent}, ${null}, 'user', 1, ${now}),
                (${botId}, 'MEMORY.md', 'memory_index', 'Memory Index', ${memoryIndexContent}, ${null}, 'user', 1, ${now})
            `;
          for (const playbook of template?.playbooks ?? []) {
            const playbookPath = `playbooks/${playbook.slug}.md`;
            yield* sql`
                INSERT INTO bot_documents (
                  bot_id, path, kind, title, content, previous_content, updated_by, revision, updated_at
                ) VALUES (
                  ${botId}, ${playbookPath}, 'playbook', ${playbook.title}, ${playbook.content},
                  ${null}, 'user', 1, ${now}
                )
              `;
          }
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isUniqueConstraintError(cause)
            ? new BotHandleConflictError({ handle: input.handle })
            : mapSqlError("create")(cause),
        ),
      );

    if (input.hindsightApiKey !== undefined && input.hindsightApiKey.trim().length > 0) {
      yield* secrets
        .set(
          hindsightApiKeySecretName(botId),
          new TextEncoder().encode(input.hindsightApiKey.trim()),
        )
        .pipe(Effect.mapError(mapSqlError("saveHindsightApiKey")));
    }

    const created = yield* get(botId);
    yield* publish({ type: "botUpserted", bot: created });
    return created;
  });

  const update = Effect.fn("BotService.update")(function* (
    input: BotUpdateInput,
  ): Effect.fn.Return<BotRecord, BotError> {
    const existing = yield* get(input.botId);
    const now = yield* nowIso();
    const nextHomeProjectId = input.homeProjectId ?? existing.homeProjectId;
    const nextAllowedProjectIds =
      input.allowedProjectIds !== undefined
        ? Array.from(new Set<ProjectId>([nextHomeProjectId, ...input.allowedProjectIds]))
        : Array.from(new Set<ProjectId>([nextHomeProjectId, ...existing.allowedProjectIds]));
    const nextModelSelection =
      input.defaultModelSelection !== undefined
        ? input.defaultModelSelection
        : existing.defaultModelSelection;
    const nextMemoryProvider = input.memoryProvider ?? existing.memoryProvider;

    yield* sql`
        UPDATE bots
        SET
          handle = ${input.handle ?? existing.handle},
          name = ${input.name ?? existing.name},
          description = ${input.description !== undefined ? input.description.trim() : existing.description},
          home_project_id = ${nextHomeProjectId},
          allowed_project_ids_json = ${encodeJson(nextAllowedProjectIds)},
          default_model_selection_json = ${nextModelSelection ? encodeJson(nextModelSelection) : null},
          runtime_mode = ${input.runtimeMode ?? existing.runtimeMode},
          memory_provider_json = ${encodeJson(nextMemoryProvider)},
          max_runs_per_day = ${input.maxRunsPerDay ?? existing.maxRunsPerDay},
          updated_at = ${now}
        WHERE id = ${input.botId}
      `.pipe(
      Effect.mapError((cause) =>
        isUniqueConstraintError(cause)
          ? new BotHandleConflictError({ handle: input.handle ?? existing.handle })
          : mapSqlError("update")(cause),
      ),
    );

    const previousBaseUrl =
      existing.memoryProvider.kind === "hindsight"
        ? existing.memoryProvider.baseUrl.trim()
        : undefined;
    const nextBaseUrl =
      nextMemoryProvider.kind === "hindsight" ? nextMemoryProvider.baseUrl.trim() : undefined;
    const hindsightEndpointChanged =
      previousBaseUrl !== undefined && previousBaseUrl !== nextBaseUrl;

    if (input.hindsightApiKey !== undefined) {
      const trimmed = input.hindsightApiKey.trim();
      if (trimmed.length === 0) {
        yield* secrets
          .remove(hindsightApiKeySecretName(input.botId))
          .pipe(Effect.mapError(mapSqlError("removeHindsightApiKey")));
      } else {
        yield* secrets
          .set(hindsightApiKeySecretName(input.botId), new TextEncoder().encode(trimmed))
          .pipe(Effect.mapError(mapSqlError("saveHindsightApiKey")));
      }
    } else if (hindsightEndpointChanged) {
      yield* secrets
        .remove(hindsightApiKeySecretName(input.botId))
        .pipe(Effect.mapError(mapSqlError("clearHindsightApiKeyOnEndpointChange")));
    }

    const nextRuntimeMode = input.runtimeMode ?? existing.runtimeMode;
    if (nextRuntimeMode !== existing.runtimeMode && existing.mainThreadId !== null) {
      yield* threadManagement
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`bot:runtime-mode:${existing.id}:${yield* nextUuid()}`),
          threadId: existing.mainThreadId,
          runtimeMode: nextRuntimeMode,
        })
        .pipe(Effect.ignore);
    }

    const updated = yield* get(input.botId);
    yield* publish({ type: "botUpserted", bot: updated });
    return updated;
  });

  const setArchived = Effect.fn("BotService.setArchived")(function* (
    input: BotSetArchivedInput,
  ): Effect.fn.Return<BotRecord, BotError> {
    const existing = yield* get(input.botId);
    const now = yield* nowIso();
    const archivedAt = input.archived ? now : null;
    yield* sql`
        UPDATE bots
        SET archived_at = ${archivedAt}, updated_at = ${now}
        WHERE id = ${input.botId}
      `.pipe(Effect.mapError(mapSqlError("setArchived")));

    // Preserve routine `enabled` flags when archiving; recompute future `next_run_at` on restore
    // so missed runs while archived are never replayed.
    const routineRows = yield* sql<BotRoutineRow>`
        SELECT * FROM bot_routines WHERE bot_id = ${input.botId}
      `.pipe(Effect.mapError(mapSqlError("setArchived.listRoutines")));
    const nowDateTime = DateTime.nowUnsafe();
    for (const row of routineRows) {
      const routine = decodeBotRoutineRow(row);
      if (routine === null) continue;
      const nextRunAt = computeRoutineNextRunIso(
        routine.schedule,
        routine.enabled,
        input.archived,
        nowDateTime,
      );
      yield* sql`
          UPDATE bot_routines
          SET next_run_at = ${nextRunAt}, updated_at = ${now}
          WHERE id = ${routine.id}
        `.pipe(Effect.mapError(mapSqlError("setArchived.updateRoutine")));
      yield* publish({
        type: "routineUpserted",
        routine: { ...routine, nextRunAt, updatedAt: now },
      });
    }

    const updated = yield* get(existing.id);
    yield* publish({ type: "botUpserted", bot: updated });
    return updated;
  });

  const deleteBot = Effect.fn("BotService.delete")(function* (
    botId: BotId,
  ): Effect.fn.Return<boolean, BotError> {
    const existing = yield* getBotRow(botId);
    if (existing === null) return false;
    yield* secrets.remove(hindsightApiKeySecretName(botId)).pipe(Effect.ignore);
    yield* sql`DELETE FROM bots WHERE id = ${botId}`.pipe(Effect.mapError(mapSqlError("delete")));
    yield* publish({ type: "botDeleted", botId });
    return true;
  });

  const ensureMainThread = Effect.fn("BotService.ensureMainThread")(function* (
    botId: BotId,
  ): Effect.fn.Return<BotEnsureMainThreadResult, BotError> {
    return yield* mainThreadLock.withPermits(1)(
      Effect.gen(function* () {
        const row = yield* getBotRow(botId);
        if (row === null) return yield* new BotNotFoundError({ botId });
        if (row.main_thread_id !== null && row.main_thread_confirmed === 1) {
          const existingThreadId = ThreadId.make(row.main_thread_id);
          const shell = yield* threadManagement
            .getThreadShell(existingThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell !== null && shell.deletedAt === null) {
            const bot = yield* hydrateBot(row);
            return { bot, threadId: existingThreadId, created: false };
          }
        }

        const bot = yield* hydrateBot(row);
        const reusingPendingReservation =
          row.main_thread_id !== null && row.main_thread_confirmed === 0;
        const generation = reusingPendingReservation
          ? row.main_thread_generation
          : row.main_thread_generation + 1;
        const reservedThreadId = reusingPendingReservation
          ? ThreadId.make(row.main_thread_id!)
          : ThreadId.make(`bot:${bot.id}:main:${generation}`);
        const commandId = CommandId.make(`bot:ensure-main:${bot.id}:${generation}`);
        const now = yield* nowIso();

        if (!reusingPendingReservation) {
          // Reserve thread ID and generation unconfirmed so failed launches retry idempotently.
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`
                  UPDATE bots
                  SET main_thread_id = ${reservedThreadId},
                      main_thread_generation = ${generation},
                      main_thread_confirmed = 0,
                      updated_at = ${now}
                  WHERE id = ${bot.id}
                `;
                yield* sql`
                  INSERT OR REPLACE INTO bot_threads (thread_id, bot_id, role, created_at)
                  VALUES (${reservedThreadId}, ${bot.id}, 'main', ${now})
                `;
              }),
            )
            .pipe(Effect.mapError(mapSqlError("ensureMainThread.reserve")));
        }

        const modelSelection = yield* resolveFallbackModelSelection(bot.defaultModelSelection);
        const launched = yield* threadLaunch
          .launch({
            commandId,
            threadId: reservedThreadId,
            projectId: bot.homeProjectId,
            title: `${bot.name} (@${bot.handle})`,
            titleRenamed: true,
            modelSelection,
            runtimeMode: bot.runtimeMode,
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(
            Effect.tapError((error) => {
              const causeTag =
                typeof error === "object" && error !== null && "cause" in error
                  ? (error.cause as { _tag?: unknown } | undefined)?._tag
                  : undefined;
              const tag =
                typeof error === "object" && error !== null && "_tag" in error
                  ? (error as { _tag?: unknown })._tag
                  : undefined;
              if (
                tag === "OrchestratorCommandPreviouslyRejectedError" ||
                causeTag === "OrchestratorCommandPreviouslyRejectedError"
              ) {
                // Rotate past a permanently rejected commandId so the next attempt gets a fresh generation.
                return sql`
                  UPDATE bots
                  SET main_thread_id = NULL, main_thread_confirmed = 0
                  WHERE id = ${bot.id} AND main_thread_confirmed = 0
                `.pipe(Effect.ignore);
              }
              return Effect.void;
            }),
            Effect.mapError(mapSqlError("ensureMainThread.launch")),
          );

        yield* sql`
          UPDATE bots
          SET main_thread_id = ${launched.threadId},
              main_thread_confirmed = 1,
              updated_at = ${yield* nowIso()}
          WHERE id = ${bot.id}
        `.pipe(Effect.mapError(mapSqlError("ensureMainThread.confirm")));

        const refreshed = yield* get(bot.id);
        yield* publish({ type: "botUpserted", bot: refreshed });
        yield* publish({ type: "threadOwned", botId: bot.id, threadId: launched.threadId });
        return { bot: refreshed, threadId: launched.threadId, created: true };
      }),
    );
  });

  const listDocuments = (botId: BotId) =>
    get(botId).pipe(Effect.andThen(memory.listDocuments(botId)));

  const readDocument = (input: BotDocumentReadInput) =>
    get(input.botId).pipe(Effect.andThen(memory.readDocument(input.botId, input.path)));

  const writeDocument = Effect.fn("BotService.writeDocument")(function* (
    input: BotDocumentWriteInput,
    author: BotDocumentAuthor = "user",
  ): Effect.fn.Return<BotDocument, BotError> {
    const bot = yield* get(input.botId);
    const doc = yield* memory.retain({
      botId: bot.id,
      provider: bot.memoryProvider,
      path: input.path,
      content: input.content,
      title: input.title,
      author,
      expectedRevision: input.expectedRevision,
    });
    yield* publish({ type: "documentChanged", botId: bot.id, path: doc.path });
    return doc;
  });

  const revertDocument = Effect.fn("BotService.revertDocument")(function* (
    input: BotDocumentReadInput,
  ): Effect.fn.Return<BotDocument, BotError> {
    const bot = yield* get(input.botId);
    const doc = yield* memory.revertDocument(bot.id, input.path);
    yield* publish({ type: "documentChanged", botId: bot.id, path: doc.path });
    return doc;
  });

  const deleteDocument = Effect.fn("BotService.deleteDocument")(function* (
    input: BotDocumentReadInput,
  ): Effect.fn.Return<boolean, BotError> {
    const bot = yield* get(input.botId);
    const deleted = yield* memory.deleteDocument(bot.id, input.path);
    if (deleted) {
      yield* publish({ type: "documentChanged", botId: bot.id, path: input.path });
    }
    return deleted;
  });

  const searchMemory = Effect.fn("BotService.searchMemory")(function* (
    input: BotSearchMemoryInput,
  ): Effect.fn.Return<ReadonlyArray<BotMemorySearchHit>, BotError> {
    const bot = yield* get(input.botId);
    return yield* memory.search({
      botId: bot.id,
      provider: bot.memoryProvider,
      query: input.query,
      limit: input.limit ?? 10,
    });
  });

  const searchTrajectory = Effect.fn("BotService.searchTrajectory")(function* (input: {
    readonly botId: BotId;
    readonly query: string;
    readonly limit?: number | undefined;
  }): Effect.fn.Return<ReadonlyArray<BotTrajectoryHit>, BotError> {
    yield* get(input.botId);
    const limit = Math.max(1, Math.min(20, input.limit ?? 8));
    const needle = input.query.trim().toLowerCase();
    if (needle.length === 0) return [];
    const threadRows = yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM bot_threads
        WHERE bot_id = ${input.botId}
        ORDER BY created_at DESC
        LIMIT 20
      `.pipe(Effect.mapError(mapSqlError("searchTrajectory")));
    const hits: Array<BotTrajectoryHit> = [];
    for (const row of threadRows) {
      if (hits.length >= limit) break;
      const threadId = ThreadId.make(row.thread_id);
      const projection = yield* projections
        .getThreadProjection(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (projection === null || projection.thread.deletedAt !== null) continue;
      const titleMatch = projection.thread.title.toLowerCase().includes(needle);
      let matchedSnippet: string | null = titleMatch ? projection.thread.title : null;
      if (matchedSnippet === null) {
        for (let i = projection.turnItems.length - 1; i >= 0; i -= 1) {
          const item = projection.turnItems[i]!;
          if (item.type !== "user_message" && item.type !== "assistant_message") continue;
          const text = item.text ?? "";
          const idx = text.toLowerCase().indexOf(needle);
          if (idx >= 0) {
            const start = Math.max(0, idx - 60);
            matchedSnippet = text
              .slice(start, start + 240)
              .replaceAll(/\s+/g, " ")
              .trim();
            break;
          }
        }
      }
      if (matchedSnippet !== null) {
        hits.push({
          threadId,
          title: projection.thread.title,
          snippet: matchedSnippet,
          updatedAt: DateTime.formatIso(projection.thread.updatedAt) as IsoDateTime,
        });
      }
    }
    return hits;
  });

  const listRoutines = Effect.fn("BotService.listRoutines")(function* (botId: BotId) {
    yield* get(botId);
    const rows = yield* sql<BotRoutineRow>`
        SELECT * FROM bot_routines WHERE bot_id = ${botId} ORDER BY created_at ASC
      `.pipe(Effect.mapError(mapSqlError("listRoutines")));
    const routines: Array<BotRoutine> = [];
    for (const row of rows) {
      const decoded = decodeBotRoutineRow(row);
      if (decoded !== null) routines.push(decoded);
    }
    return routines;
  });

  const getRoutineRow = (routineId: BotRoutineId) =>
    sql<BotRoutineRow>`SELECT * FROM bot_routines WHERE id = ${routineId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(mapSqlError("getRoutineRow")),
    );

  const upsertRoutine = Effect.fn("BotService.upsertRoutine")(function* (
    input: BotRoutineUpsertInput,
  ): Effect.fn.Return<BotRoutine, BotError> {
    const bot = yield* get(input.botId);
    if (!input.playbookPath.startsWith("playbooks/")) {
      return yield* new BotValidationError({
        detail: "A routine must target a playbook document under playbooks/<slug>.md.",
      });
    }
    if (input.gate !== undefined && input.gate !== null && gatePolicyBlock !== undefined) {
      return yield* new BotValidationError({ detail: gatePolicyBlock });
    }
    const doc = yield* memory.readDocument(bot.id, input.playbookPath);
    if (doc === null) {
      return yield* new BotValidationError({
        detail: `Playbook ${input.playbookPath} does not exist for @${bot.handle}.`,
      });
    }
    const now = yield* nowIso();
    const enabled = input.enabled ?? true;
    const nextRunAt = computeRoutineNextRunIso(input.schedule, enabled, bot.archivedAt !== null);
    const routineId =
      input.id ?? BotRoutineId.make(`br_${(yield* nextUuid()).replaceAll("-", "").slice(0, 16)}`);

    if (input.id !== undefined) {
      const existing = yield* getRoutineRow(input.id);
      if (existing === null || existing.bot_id !== bot.id) {
        return yield* new BotValidationError({ detail: `Routine ${input.id} was not found.` });
      }
      // Omitting `gate` on update preserves the existing gate; pass `null` explicitly to remove it.
      const nextGateJson =
        input.gate === undefined
          ? existing.gate_json
          : input.gate === null
            ? null
            : encodeJson(input.gate);
      yield* sql`
          UPDATE bot_routines
          SET
            playbook_path = ${input.playbookPath},
            name = ${input.name},
            schedule_json = ${encodeJson(input.schedule)},
            gate_json = ${nextGateJson},
            enabled = ${enabled ? 1 : 0},
            next_run_at = ${nextRunAt},
            claimed_due_at = ${null},
            updated_at = ${now}
          WHERE id = ${routineId}
        `.pipe(Effect.mapError(mapSqlError("upsertRoutine.update")));
    } else {
      yield* sql`
          INSERT INTO bot_routines (
            id, bot_id, playbook_path, name, schedule_json, gate_json,
            enabled, next_run_at, last_run_at, last_run_thread_id,
            last_gate_hash, last_gate_result, last_gate_error, created_at, updated_at
          ) VALUES (
            ${routineId},
            ${bot.id},
            ${input.playbookPath},
            ${input.name},
            ${encodeJson(input.schedule)},
            ${input.gate ? encodeJson(input.gate) : null},
            ${enabled ? 1 : 0},
            ${nextRunAt},
            ${null},
            ${null},
            ${null},
            ${null},
            ${null},
            ${now},
            ${now}
          )
        `.pipe(Effect.mapError(mapSqlError("upsertRoutine.insert")));
    }

    const row = yield* getRoutineRow(routineId);
    const decoded = row === null ? null : decodeBotRoutineRow(row);
    if (decoded === null) {
      return yield* new BotOperationError({
        operation: "upsertRoutine",
        detail: "Failed to reload saved routine.",
      });
    }
    yield* publish({ type: "routineUpserted", routine: decoded });
    return decoded;
  });

  const toggleRoutine = Effect.fn("BotService.toggleRoutine")(function* (
    input: BotRoutineToggleInput,
  ): Effect.fn.Return<BotRoutine, BotError> {
    const row = yield* getRoutineRow(input.routineId);
    if (row === null) {
      return yield* new BotValidationError({ detail: `Routine ${input.routineId} was not found.` });
    }
    const existing = decodeBotRoutineRow(row);
    if (existing === null) {
      return yield* new BotOperationError({
        operation: "toggleRoutine",
        detail: "Corrupted routine schedule.",
      });
    }
    const bot = yield* get(existing.botId);
    if (input.enabled && existing.gate !== undefined && gatePolicyBlock !== undefined) {
      return yield* new BotValidationError({ detail: gatePolicyBlock });
    }
    const now = yield* nowIso();
    const nextRunAt = computeRoutineNextRunIso(
      existing.schedule,
      input.enabled,
      bot.archivedAt !== null,
    );
    yield* sql`
        UPDATE bot_routines
        SET enabled = ${input.enabled ? 1 : 0},
            next_run_at = ${nextRunAt},
            claimed_due_at = ${null},
            updated_at = ${now}
        WHERE id = ${input.routineId}
      `.pipe(Effect.mapError(mapSqlError("toggleRoutine")));
    const updated: BotRoutine = {
      ...existing,
      enabled: input.enabled,
      nextRunAt,
      updatedAt: now,
    };
    yield* publish({ type: "routineUpserted", routine: updated });
    return updated;
  });

  const deleteRoutine = Effect.fn("BotService.deleteRoutine")(function* (
    routineId: BotRoutineId,
  ): Effect.fn.Return<boolean, BotError> {
    const row = yield* getRoutineRow(routineId);
    if (row === null) return false;
    yield* sql`DELETE FROM bot_routines WHERE id = ${routineId}`.pipe(
      Effect.mapError(mapSqlError("deleteRoutine")),
    );
    yield* publish({
      type: "routineDeleted",
      botId: BotId.make(row.bot_id),
      routineId,
    });
    return true;
  });

  const launchPlaybookRun = Effect.fn("BotService.launchPlaybookRun")(function* (input: {
    readonly botId: BotId;
    readonly playbookPath: BotDocumentPath;
    readonly extraPrompt?: string | undefined;
    readonly projectId?: ProjectId | undefined;
    readonly routine?: BotRoutine | undefined;
    readonly dueAt?: IsoDateTime | undefined;
    readonly expectedRoutineUpdatedAt?: IsoDateTime | undefined;
    readonly gateHash?: string | null | undefined;
    readonly gateOutput?: string | undefined;
  }): Effect.fn.Return<BotRunResult, BotError> {
    const botPrecheck = yield* get(input.botId);
    if (botPrecheck.archivedAt !== null) {
      return yield* new BotArchivedError({ botId: botPrecheck.id, handle: botPrecheck.handle });
    }
    const playbook = yield* memory.readDocument(botPrecheck.id, input.playbookPath);
    if (playbook === null) {
      return yield* new BotValidationError({
        detail: `Playbook ${input.playbookPath} was not found.`,
      });
    }
    const targetProjectId = input.projectId ?? botPrecheck.homeProjectId;
    yield* assertProjectAllowed(botPrecheck, targetProjectId);
    const modelSelection = yield* resolveFallbackModelSelection(botPrecheck.defaultModelSelection);

    if (input.routine !== undefined && input.expectedRoutineUpdatedAt !== undefined) {
      const fresh = yield* getRoutineRow(input.routine.id);
      if (
        fresh === null ||
        fresh.enabled !== 1 ||
        fresh.updated_at !== input.expectedRoutineUpdatedAt
      ) {
        return yield* new BotValidationError({
          detail: "Routine changed or was disabled before launch.",
        });
      }
    }

    const { bot, runsToday, day } = yield* consumeDailyRun(input.botId);
    const deterministicKey =
      input.routine !== undefined && input.dueAt !== undefined
        ? NodeCrypto.createHash("sha256")
            .update(`${input.routine.id}:${input.dueAt}`)
            .digest("hex")
            .slice(0, 12)
        : (yield* nextUuid()).replaceAll("-", "").slice(0, 12);
    const threadId = ThreadId.make(`bot:${bot.id}:run:${deterministicKey}`);
    const now = yield* nowIso();
    const promptParts = [
      `Execute playbook \`${playbook.path}\` (${playbook.title}).`,
      "",
      playbook.content.trim(),
    ];
    if (input.gateOutput && input.gateOutput.trim().length > 0) {
      promptParts.push(
        "",
        "Gate command output:",
        "```",
        input.gateOutput.trim().slice(0, 4_000),
        "```",
      );
    }
    if (input.extraPrompt && input.extraPrompt.trim().length > 0) {
      promptParts.push("", "Additional instructions:", input.extraPrompt.trim());
    }

    yield* sql`
        INSERT OR REPLACE INTO bot_threads (thread_id, bot_id, role, created_at)
        VALUES (${threadId}, ${bot.id}, 'run', ${now})
      `.pipe(
      Effect.mapError(mapSqlError("launchPlaybookRun.recordThread")),
      Effect.onError(() => refundDailyRun(bot.id, day)),
    );

    const launched = yield* threadLaunch
      .launch({
        commandId: CommandId.make(`bot:playbook:${bot.id}:${deterministicKey}`),
        threadId,
        projectId: targetProjectId,
        title: `${bot.name} · ${playbook.title}`,
        titleRenamed: true,
        modelSelection,
        runtimeMode: bot.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: MessageId.make(`bot-run-msg:${deterministicKey}`),
          text: promptParts.join("\n"),
          attachments: [],
        },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError(mapSqlError("launchPlaybookRun.launch")),
        Effect.onError(() => refundDailyRun(bot.id, day)),
      );

    yield* publish({ type: "threadOwned", botId: bot.id, threadId: launched.threadId });

    if (input.routine !== undefined) {
      const nextRunAt = computeRoutineNextRunIso(
        input.routine.schedule,
        input.routine.enabled,
        bot.archivedAt !== null,
      );
      if (input.expectedRoutineUpdatedAt !== undefined) {
        yield* sql`
            UPDATE bot_routines
            SET
              last_run_at = ${now},
              last_run_thread_id = ${launched.threadId},
              next_run_at = ${nextRunAt},
              last_gate_hash = ${input.gateHash ?? null},
              last_gate_result = 'ran',
              last_gate_error = ${null},
              claimed_due_at = ${null},
              updated_at = ${now}
            WHERE id = ${input.routine.id} AND updated_at = ${input.expectedRoutineUpdatedAt}
          `.pipe(Effect.mapError(mapSqlError("launchPlaybookRun.updateRoutine")));
      } else {
        yield* sql`
            UPDATE bot_routines
            SET
              last_run_at = ${now},
              last_run_thread_id = ${launched.threadId},
              next_run_at = ${nextRunAt},
              last_gate_hash = ${input.gateHash ?? null},
              last_gate_result = 'ran',
              last_gate_error = ${null},
              claimed_due_at = ${null},
              updated_at = ${now}
            WHERE id = ${input.routine.id}
          `.pipe(Effect.mapError(mapSqlError("launchPlaybookRun.updateRoutine")));
      }
      const reloaded = yield* getRoutineRow(input.routine.id);
      const decoded = reloaded === null ? null : decodeBotRoutineRow(reloaded);
      if (decoded !== null) {
        yield* publish({ type: "routineUpserted", routine: decoded });
      }
    }

    return { botId: bot.id, threadId: launched.threadId, runsToday };
  });

  const runPlaybook = (input: BotRunPlaybookInput) =>
    launchPlaybookRun({
      botId: input.botId,
      playbookPath: input.playbookPath,
      extraPrompt: input.extraPrompt,
      projectId: input.projectId,
    });

  const runRoutineNow = Effect.fn("BotService.runRoutineNow")(function* (
    routineId: BotRoutineId,
  ): Effect.fn.Return<BotRunResult, BotError> {
    const row = yield* getRoutineRow(routineId);
    if (row === null) {
      return yield* new BotValidationError({ detail: `Routine ${routineId} was not found.` });
    }
    const routine = decodeBotRoutineRow(row);
    if (routine === null) {
      return yield* new BotOperationError({
        operation: "runRoutineNow",
        detail: "Corrupted routine schedule.",
      });
    }
    return yield* launchPlaybookRun({
      botId: routine.botId,
      playbookPath: routine.playbookPath,
      routine,
    });
  });

  const executeScheduledRoutine = (
    routine: BotRoutine,
    gateResult: {
      readonly dueAt: IsoDateTime;
      readonly expectedUpdatedAt: IsoDateTime;
      readonly gateHash: string | null;
      readonly gateOutput?: string | undefined;
    },
  ) =>
    launchPlaybookRun({
      botId: routine.botId,
      playbookPath: routine.playbookPath,
      routine,
      dueAt: gateResult.dueAt,
      expectedRoutineUpdatedAt: gateResult.expectedUpdatedAt,
      gateHash: gateResult.gateHash,
      gateOutput: gateResult.gateOutput,
    });

  const recordRoutineGateOutcome = Effect.fn("BotService.recordRoutineGateOutcome")(
    function* (input: {
      readonly routineId: BotRoutineId;
      readonly expectedUpdatedAt?: IsoDateTime | undefined;
      readonly nextRunAt: IsoDateTime | null;
      readonly gateHash: string | null;
      readonly gateResult: BotRoutineGateResult;
      readonly gateError: string | null;
    }): Effect.fn.Return<void, BotError> {
      const now = yield* nowIso();
      if (input.expectedUpdatedAt !== undefined) {
        yield* sql`
          UPDATE bot_routines
          SET
            next_run_at = ${input.nextRunAt},
            last_gate_hash = ${input.gateHash},
            last_gate_result = ${input.gateResult},
            last_gate_error = ${input.gateError},
            claimed_due_at = ${null},
            updated_at = ${now}
          WHERE id = ${input.routineId} AND updated_at = ${input.expectedUpdatedAt}
        `.pipe(Effect.mapError(mapSqlError("recordRoutineGateOutcome")));
      } else {
        yield* sql`
          UPDATE bot_routines
          SET
            next_run_at = ${input.nextRunAt},
            last_gate_hash = ${input.gateHash},
            last_gate_result = ${input.gateResult},
            last_gate_error = ${input.gateError},
            claimed_due_at = ${null},
            updated_at = ${now}
          WHERE id = ${input.routineId}
        `.pipe(Effect.mapError(mapSqlError("recordRoutineGateOutcome")));
      }
      const row = yield* getRoutineRow(input.routineId);
      const decoded = row === null ? null : decodeBotRoutineRow(row);
      if (decoded !== null) {
        yield* publish({ type: "routineUpserted", routine: decoded });
      }
    },
  );

  const dispatchMessage = Effect.fn("BotService.dispatchMessage")(function* (
    input: BotDispatchMessageInput,
    createdBy: "user" | "agent" = "user",
  ): Effect.fn.Return<BotRunResult, BotError> {
    const botPrecheck = yield* get(input.botId);
    if (botPrecheck.archivedAt !== null) {
      return yield* new BotArchivedError({ botId: botPrecheck.id, handle: botPrecheck.handle });
    }
    const { bot, runsToday, day } = yield* consumeDailyRun(input.botId);
    const ensured = yield* ensureMainThread(bot.id).pipe(
      Effect.onError(() => refundDailyRun(bot.id, day)),
    );
    const mainShell = yield* threadManagement
      .getThreadShell(ensured.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const targetProjectId = mainShell?.projectId ?? bot.homeProjectId;
    const dispatchKey = (yield* nextUuid()).replaceAll("-", "").slice(0, 12);
    yield* threadManagement
      .sendToThread({
        projectId: targetProjectId,
        commandId: CommandId.make(`bot:dispatch:${bot.id}:${dispatchKey}`),
        threadId: ensured.threadId,
        messageId: MessageId.make(`bot-msg:${dispatchKey}`),
        ...(input.sourceThreadId !== undefined ? { senderThreadId: input.sourceThreadId } : {}),
        text: input.message,
        attachments: [],
        mode: "queue",
        createdBy: input.sourceThreadId !== undefined ? "agent" : createdBy,
        creationSource: "server",
      })
      .pipe(
        Effect.mapError(mapSqlError("dispatchMessage")),
        Effect.onError(() => refundDailyRun(bot.id, day)),
      );
    return { botId: bot.id, threadId: ensured.threadId, runsToday };
  });

  const releaseStaleRoutineClaims = Effect.fn("BotService.releaseStaleRoutineClaims")(function* () {
    yield* sql`
      UPDATE bot_routines
      SET claimed_due_at = NULL
      WHERE claimed_due_at IS NOT NULL
    `.pipe(Effect.mapError(mapSqlError("releaseStaleRoutineClaims")));
  });

  const releaseRoutineClaim = Effect.fn("BotService.releaseRoutineClaim")(function* (
    routineId: BotRoutineId,
  ) {
    yield* sql`
      UPDATE bot_routines
      SET claimed_due_at = NULL
      WHERE id = ${routineId}
    `.pipe(Effect.mapError(mapSqlError("releaseRoutineClaim")));
  });

  const resolveBotForThread = Effect.fn("BotService.resolveBotForThread")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<BotRecord | null> {
    const rows = yield* sql<{ bot_id: string }>`
        SELECT bot_id FROM bot_threads WHERE thread_id = ${threadId}
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ bot_id: string }>));
    const botId = rows[0]?.bot_id;
    if (botId === undefined) return null;
    return yield* get(BotId.make(botId)).pipe(Effect.orElseSucceed(() => null));
  });

  const buildBotRuntimeContext = Effect.fn("BotService.buildBotRuntimeContext")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<string | undefined> {
    const bot = yield* resolveBotForThread(threadId);
    if (bot === null) return undefined;
    const docs = yield* memory.listDocuments(bot.id).pipe(Effect.orElseSucceed(() => []));
    const soulDoc = yield* memory
      .readDocument(bot.id, "SOUL.md" as BotDocumentPath)
      .pipe(Effect.orElseSucceed(() => null));
    const memoryIndexDoc = yield* memory
      .readDocument(bot.id, "MEMORY.md" as BotDocumentPath)
      .pipe(Effect.orElseSucceed(() => null));
    const topicPaths = docs.filter((doc) => doc.kind === "memory").map((doc) => doc.path);
    const playbookPaths = docs.filter((doc) => doc.kind === "playbook").map((doc) => doc.path);
    return formatBotRuntimeContext({
      handle: bot.handle,
      name: bot.name,
      soul: soulDoc?.content ?? null,
      memoryIndex: memoryIndexDoc?.content ?? null,
      topicPaths,
      playbookPaths,
      memoryProviderKind: bot.memoryProvider.kind,
    });
  });

  const listProtectedMainThreadIds = Effect.fn("BotService.listProtectedMainThreadIds")(
    function* (): Effect.fn.Return<ReadonlySet<ThreadId>> {
      const rows = yield* sql<{ main_thread_id: string }>`
          SELECT main_thread_id FROM bots
          WHERE archived_at IS NULL AND main_thread_id IS NOT NULL
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ main_thread_id: string }>));
      return new Set(rows.map((row) => ThreadId.make(row.main_thread_id)));
    },
  );

  const listTemplates = Effect.fn("BotService.listTemplates")(() => Effect.succeed(BOT_TEMPLATES));

  return BotService.of({
    subscribe,
    snapshot,
    list,
    get,
    getByHandle,
    create,
    update,
    setArchived,
    delete: deleteBot,
    ensureMainThread,
    listDocuments,
    readDocument,
    writeDocument,
    revertDocument,
    deleteDocument,
    searchMemory,
    searchTrajectory,
    listRoutines,
    upsertRoutine,
    toggleRoutine,
    deleteRoutine,
    runPlaybook,
    runRoutineNow,
    dispatchMessage,
    releaseStaleRoutineClaims,
    releaseRoutineClaim,
    listTemplates,
    resolveBotForThread,
    buildBotRuntimeContext,
    listProtectedMainThreadIds,
    executeScheduledRoutine,
    recordRoutineGateOutcome,
  });
});

export const layer = Layer.effect(BotService, make());

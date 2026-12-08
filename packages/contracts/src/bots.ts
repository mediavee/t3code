import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ScheduledTaskGate, ScheduledTaskSchedule } from "./scheduledTask.ts";

export const BotId = TrimmedNonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

export const BotRoutineId = TrimmedNonEmptyString.pipe(Schema.brand("BotRoutineId"));
export type BotRoutineId = typeof BotRoutineId.Type;

export const BOT_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const BotHandle = TrimmedNonEmptyString.check(Schema.isPattern(BOT_HANDLE_PATTERN)).annotate(
  {
    description: "Lowercase handle such as pr-reviewer or infra_ops (1-32 chars).",
  },
);
export type BotHandle = typeof BotHandle.Type;

export const BotDocumentKind = Schema.Literals(["soul", "memory_index", "memory", "playbook"]);
export type BotDocumentKind = typeof BotDocumentKind.Type;

export const BotDocumentAuthor = Schema.Literals(["user", "agent"]);
export type BotDocumentAuthor = typeof BotDocumentAuthor.Type;

export const BOT_DEFAULT_MAX_RUNS_PER_DAY = 30;
export const BOT_MAX_DOCUMENT_BYTES = 128 * 1024;
export const BOT_DOCUMENT_PATH_PATTERN =
  /^(?:SOUL\.md|MEMORY\.md|(?:memory|playbooks)\/[a-z0-9][a-z0-9._-]{0,63}\.md)$/;

export const BotDocumentPath = TrimmedNonEmptyString.check(
  Schema.isPattern(BOT_DOCUMENT_PATH_PATTERN),
).annotate({
  description: "Bot document path: SOUL.md, MEMORY.md, memory/<slug>.md, or playbooks/<slug>.md.",
});
export type BotDocumentPath = typeof BotDocumentPath.Type;

export const BotMemoryProviderBuiltin = Schema.Struct({
  kind: Schema.Literal("builtin"),
});
export type BotMemoryProviderBuiltin = typeof BotMemoryProviderBuiltin.Type;

export const BotHindsightUrl = TrimmedNonEmptyString.check(
  Schema.isPattern(/^https?:\/\/[^\s/$.?#].[^\s]*$/i),
).annotate({
  description: "HTTP(S) base URL of a Hindsight memory server.",
});

export const BotMemoryProviderHindsight = Schema.Struct({
  kind: Schema.Literal("hindsight"),
  baseUrl: BotHindsightUrl,
  bankId: TrimmedNonEmptyString,
});
export type BotMemoryProviderHindsight = typeof BotMemoryProviderHindsight.Type;

export const BotMemoryProviderConfig = Schema.Union([
  BotMemoryProviderBuiltin,
  BotMemoryProviderHindsight,
]);
export type BotMemoryProviderConfig = typeof BotMemoryProviderConfig.Type;

export const BotRecord = Schema.Struct({
  id: BotId,
  handle: BotHandle,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  homeProjectId: ProjectId,
  allowedProjectIds: Schema.Array(ProjectId),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: RuntimeMode,
  memoryProvider: BotMemoryProviderConfig,
  hasHindsightApiKey: Schema.Boolean,
  maxRunsPerDay: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  runsToday: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  mainThreadId: Schema.NullOr(ThreadId),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotRecord = typeof BotRecord.Type;

export const BotDocumentRef = Schema.Struct({
  botId: BotId,
  path: BotDocumentPath,
  kind: BotDocumentKind,
  title: Schema.String,
  updatedBy: BotDocumentAuthor,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  hasPreviousContent: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type BotDocumentRef = typeof BotDocumentRef.Type;

export const BotDocument = Schema.Struct({
  ...BotDocumentRef.fields,
  content: Schema.String,
  previousContent: Schema.NullOr(Schema.String),
});
export type BotDocument = typeof BotDocument.Type;

export const BotRoutineGateResult = Schema.Literals([
  "ran",
  "skipped",
  "unchanged",
  "blocked",
  "error",
]);
export type BotRoutineGateResult = typeof BotRoutineGateResult.Type;

export const BotRoutine = Schema.Struct({
  id: BotRoutineId,
  botId: BotId,
  playbookPath: BotDocumentPath,
  name: TrimmedNonEmptyString,
  schedule: ScheduledTaskSchedule,
  gate: Schema.optional(ScheduledTaskGate),
  enabled: Schema.Boolean,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunThreadId: Schema.NullOr(ThreadId),
  lastGateResult: Schema.NullOr(BotRoutineGateResult),
  lastGateError: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotRoutine = typeof BotRoutine.Type;

export const BotMemorySearchHit = Schema.Struct({
  source: Schema.Literals(["builtin", "hindsight"]),
  path: Schema.optional(BotDocumentPath),
  title: Schema.String,
  snippet: Schema.String,
  score: Schema.optional(Schema.Number),
});
export type BotMemorySearchHit = typeof BotMemorySearchHit.Type;

export const BotTrajectoryHit = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  snippet: Schema.String,
  updatedAt: IsoDateTime,
});
export type BotTrajectoryHit = typeof BotTrajectoryHit.Type;

export const BotTemplatePlaybook = Schema.Struct({
  slug: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  content: Schema.String,
});
export type BotTemplatePlaybook = typeof BotTemplatePlaybook.Type;

export const BotTemplate = Schema.Struct({
  id: TrimmedNonEmptyString,
  handle: BotHandle,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  soul: Schema.String,
  playbooks: Schema.Array(BotTemplatePlaybook),
});
export type BotTemplate = typeof BotTemplate.Type;

export const BotCreateInput = Schema.Struct({
  handle: BotHandle,
  name: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  homeProjectId: ProjectId,
  allowedProjectIds: Schema.optional(Schema.Array(ProjectId)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  runtimeMode: Schema.optional(RuntimeMode),
  memoryProvider: Schema.optional(BotMemoryProviderConfig),
  hindsightApiKey: Schema.optional(Schema.String),
  maxRunsPerDay: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  soul: Schema.optional(Schema.String),
  templateId: Schema.optional(TrimmedNonEmptyString),
});
export type BotCreateInput = typeof BotCreateInput.Type;

export const BotUpdateInput = Schema.Struct({
  botId: BotId,
  handle: Schema.optional(BotHandle),
  name: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  homeProjectId: Schema.optional(ProjectId),
  allowedProjectIds: Schema.optional(Schema.Array(ProjectId)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  runtimeMode: Schema.optional(RuntimeMode),
  memoryProvider: Schema.optional(BotMemoryProviderConfig),
  /** Omit to keep existing key, empty string to clear, non-empty string to replace. */
  hindsightApiKey: Schema.optional(Schema.String),
  maxRunsPerDay: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotIdInput = Schema.Struct({
  botId: BotId,
});
export type BotIdInput = typeof BotIdInput.Type;

export const BotSetArchivedInput = Schema.Struct({
  botId: BotId,
  archived: Schema.Boolean,
});
export type BotSetArchivedInput = typeof BotSetArchivedInput.Type;

export const BotEnsureMainThreadResult = Schema.Struct({
  bot: BotRecord,
  threadId: ThreadId,
  created: Schema.Boolean,
});
export type BotEnsureMainThreadResult = typeof BotEnsureMainThreadResult.Type;

export const BotDocumentReadInput = Schema.Struct({
  botId: BotId,
  path: BotDocumentPath,
});
export type BotDocumentReadInput = typeof BotDocumentReadInput.Type;

export const BotDocumentWriteInput = Schema.Struct({
  botId: BotId,
  path: BotDocumentPath,
  content: Schema.String,
  title: Schema.optional(Schema.String),
  expectedRevision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type BotDocumentWriteInput = typeof BotDocumentWriteInput.Type;

export const BotSearchMemoryInput = Schema.Struct({
  botId: BotId,
  query: TrimmedNonEmptyString,
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))),
});
export type BotSearchMemoryInput = typeof BotSearchMemoryInput.Type;

export const BotRoutineUpsertInput = Schema.Struct({
  id: Schema.optional(BotRoutineId),
  botId: BotId,
  playbookPath: BotDocumentPath,
  name: TrimmedNonEmptyString,
  schedule: ScheduledTaskSchedule,
  gate: Schema.optional(Schema.NullOr(ScheduledTaskGate)),
  enabled: Schema.optional(Schema.Boolean),
});
export type BotRoutineUpsertInput = typeof BotRoutineUpsertInput.Type;

export const BotRoutineToggleInput = Schema.Struct({
  routineId: BotRoutineId,
  enabled: Schema.Boolean,
});
export type BotRoutineToggleInput = typeof BotRoutineToggleInput.Type;

export const BotRoutineIdInput = Schema.Struct({
  routineId: BotRoutineId,
});
export type BotRoutineIdInput = typeof BotRoutineIdInput.Type;

export const BotRunPlaybookInput = Schema.Struct({
  botId: BotId,
  playbookPath: BotDocumentPath,
  extraPrompt: Schema.optional(Schema.String),
  projectId: Schema.optional(ProjectId),
});
export type BotRunPlaybookInput = typeof BotRunPlaybookInput.Type;

export const BotDispatchMessageInput = Schema.Struct({
  botId: BotId,
  message: TrimmedNonEmptyString,
  sourceThreadId: Schema.optional(ThreadId),
});
export type BotDispatchMessageInput = typeof BotDispatchMessageInput.Type;

export const BotRunResult = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  runsToday: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type BotRunResult = typeof BotRunResult.Type;

export const BotSnapshot = Schema.Struct({
  bots: Schema.Array(BotRecord),
  routines: Schema.Array(BotRoutine),
  threadOwners: Schema.Record(Schema.String, BotId),
});
export type BotSnapshot = typeof BotSnapshot.Type;

export const BotStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: BotSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("botUpserted"),
    bot: BotRecord,
  }),
  Schema.Struct({
    type: Schema.Literal("botDeleted"),
    botId: BotId,
  }),
  Schema.Struct({
    type: Schema.Literal("routineUpserted"),
    routine: BotRoutine,
  }),
  Schema.Struct({
    type: Schema.Literal("routineDeleted"),
    botId: BotId,
    routineId: BotRoutineId,
  }),
  Schema.Struct({
    type: Schema.Literal("documentChanged"),
    botId: BotId,
    path: BotDocumentPath,
  }),
  Schema.Struct({
    type: Schema.Literal("threadOwned"),
    botId: BotId,
    threadId: ThreadId,
  }),
]);
export type BotStreamEvent = typeof BotStreamEvent.Type;

export class BotNotFoundError extends Schema.TaggedError<BotNotFoundError>()("BotNotFoundError", {
  botId: Schema.String,
}) {
  override get message(): string {
    return `Bot ${this.botId} was not found.`;
  }
}

export class BotHandleConflictError extends Schema.TaggedError<BotHandleConflictError>()(
  "BotHandleConflictError",
  {
    handle: Schema.String,
  },
) {
  override get message(): string {
    return `A bot with handle @${this.handle} already exists.`;
  }
}

export class BotValidationError extends Schema.TaggedError<BotValidationError>()(
  "BotValidationError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class BotArchivedError extends Schema.TaggedError<BotArchivedError>()("BotArchivedError", {
  botId: Schema.String,
  handle: Schema.String,
}) {
  override get message(): string {
    return `Bot @${this.handle} is archived. Restore it before running tasks or sending messages.`;
  }
}

export class BotDailyCapError extends Schema.TaggedError<BotDailyCapError>()("BotDailyCapError", {
  botId: Schema.String,
  handle: Schema.String,
  maxRunsPerDay: Schema.Int,
}) {
  override get message(): string {
    return `Bot @${this.handle} reached its daily cap of ${this.maxRunsPerDay} runs.`;
  }
}

export class BotDocumentConflictError extends Schema.TaggedError<BotDocumentConflictError>()(
  "BotDocumentConflictError",
  {
    path: Schema.String,
    expectedRevision: Schema.Int,
    actualRevision: Schema.Int,
  },
) {
  override get message(): string {
    return `${this.path} changed concurrently (expected revision ${this.expectedRevision}, found ${this.actualRevision}).`;
  }
}

export class BotOperationError extends Schema.TaggedError<BotOperationError>()(
  "BotOperationError",
  {
    operation: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.operation}: ${this.detail}`;
  }
}

export const BotError = Schema.Union([
  BotNotFoundError,
  BotHandleConflictError,
  BotValidationError,
  BotArchivedError,
  BotDailyCapError,
  BotDocumentConflictError,
  BotOperationError,
]);
export type BotError = typeof BotError.Type;

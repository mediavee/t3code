import {
  BotDocument,
  BotDocumentKind,
  BotDocumentPath,
  BotDocumentRef,
  BotMemorySearchHit,
  BotTrajectoryHit,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as BotService from "../../../bots/BotService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const botDependencies = [
  McpInvocationContext.McpInvocationContext,
  BotService.BotService,
  ThreadManagementService.ThreadManagementService,
] as const;

const BotMemoryListTool = Tool.make("bot_memory_list", {
  description:
    "List this bot's memory documents (SOUL.md, MEMORY.md, memory/*.md, playbooks/*.md).",
  parameters: Schema.Struct({
    kind: Schema.optional(BotDocumentKind),
  }),
  success: Schema.Struct({ documents: Schema.Array(BotDocumentRef) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "List bot memory files")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotMemoryReadTool = Tool.make("bot_memory_read", {
  description: "Read one of this bot's Markdown memory or playbook documents by path.",
  parameters: Schema.Struct({
    path: BotDocumentPath,
  }),
  success: Schema.Struct({ document: Schema.NullOr(BotDocument) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "Read bot memory file")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotMemoryWriteTool = Tool.make("bot_memory_write", {
  description:
    "Create or update MEMORY.md or a topic memory file under memory/<slug>.md. SOUL.md is owner-only.",
  parameters: Schema.Struct({
    path: BotDocumentPath,
    content: Schema.String,
    title: Schema.optional(Schema.String),
    expectedRevision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  success: Schema.Struct({ document: BotDocument }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "Write bot memory file")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotMemorySearchTool = Tool.make("bot_memory_search", {
  description:
    "Search this bot's layered memory (SQLite FTS5 and Hindsight when configured) for relevant notes.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  }),
  success: Schema.Struct({ hits: Schema.Array(BotMemorySearchHit) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "Search bot memory")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotTrajectorySearchTool = Tool.make("bot_trajectory_search", {
  description: "Search this bot's own past thread trajectories and messages for prior decisions.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  }),
  success: Schema.Struct({ hits: Schema.Array(BotTrajectoryHit) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "Search bot past threads")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotPlaybookListTool = Tool.make("bot_playbook_list", {
  description: "List this bot's playbooks under playbooks/*.md.",
  parameters: Schema.Struct({
    prefix: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({ playbooks: Schema.Array(BotDocumentRef) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "List bot playbooks")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotPlaybookReadTool = Tool.make("bot_playbook_read", {
  description: "Read one of this bot's playbooks by slug (without .md) or path.",
  parameters: Schema.Struct({
    slugOrPath: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({ playbook: Schema.NullOr(BotDocument) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "Read bot playbook")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotPlaybookSaveTool = Tool.make("bot_playbook_save", {
  description: "Create or update a playbook under playbooks/<slug>.md.",
  parameters: Schema.Struct({
    slug: TrimmedNonEmptyString,
    title: Schema.optional(Schema.String),
    content: Schema.String,
  }),
  success: Schema.Struct({ playbook: BotDocument }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "Save bot playbook")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

const BotListTool = Tool.make("bot_list", {
  description: "List active bots and their @handles on this environment or a linked environment.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    includeArchived: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    bots: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        handle: Schema.String,
        name: Schema.String,
        description: Schema.String,
        archived: Schema.Boolean,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "List environment bots")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotOrPeerLink);

const BotSendTool = Tool.make("bot_send", {
  description:
    "Hand off a task or message to another active bot by @handle on this environment or a linked environment.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    handle: TrimmedNonEmptyString,
    message: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({
    botId: Schema.String,
    threadId: Schema.String,
    runsToday: Schema.Int,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies],
})
  .annotate(Tool.Title, "Send message to another bot")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotOrPeerLink);

const BotWorkflowStartTool = Tool.make("bot_workflow_start", {
  description: "Start a durable T3 Workflow run from this bot with an idempotency key.",
  parameters: Schema.Struct({
    workflow: TrimmedNonEmptyString,
    input: Schema.optional(Schema.Json),
    idempotencyKey: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({
    runId: Schema.String,
    workflow: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...botDependencies, Workflows.Workflows],
})
  .annotate(Tool.Title, "Start T3 Workflow from bot")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideBotThread);

export const BotsToolkit = Toolkit.make(
  BotMemoryListTool,
  BotMemoryReadTool,
  BotMemoryWriteTool,
  BotMemorySearchTool,
  BotTrajectorySearchTool,
  BotPlaybookListTool,
  BotPlaybookReadTool,
  BotPlaybookSaveTool,
  BotListTool,
  BotSendTool,
  BotWorkflowStartTool,
);

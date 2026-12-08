import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ComputerUseService from "../../../computerUse/ComputerUseService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ComputerUseService.ComputerUseService,
  ThreadManagementService.ThreadManagementService,
] as const;

const KeyModifierSchema = Schema.Literals(["command", "shift", "option", "control"]);

const ComputerScreenInfoTool = Tool.make("computer_screen_info", {
  description:
    "Read the macOS main display dimensions (width, height in points) and frontmost application name.",
  parameters: Schema.Struct({
    includeFrontmostApp: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    width: Schema.Number,
    height: Schema.Number,
    frontmostApp: Schema.NullOr(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies],
})
  .annotate(Tool.Title, "Read macOS screen info")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenComputerUseDisabled);

const ComputerScreenshotTool = Tool.make("computer_screenshot", {
  description:
    "Capture the macOS screen (or a region) to a PNG file path you can inspect with read_file. Respects ~/.local/state/screen.lock.",
  parameters: Schema.Struct({
    display: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
    region: Schema.optional(
      Schema.Struct({
        x: Schema.Number,
        y: Schema.Number,
        width: Schema.Number,
        height: Schema.Number,
      }),
    ),
  }),
  success: Schema.Struct({
    path: Schema.String,
    width: Schema.NullOr(Schema.Number),
    height: Schema.NullOr(Schema.Number),
    byteLength: Schema.Int,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies],
})
  .annotate(Tool.Title, "Capture macOS screenshot")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenComputerUseDisabled);

const ComputerClickTool = Tool.make("computer_click", {
  description: "Click at screen coordinates (x, y) on macOS. Respects ~/.local/state/screen.lock.",
  parameters: Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    button: Schema.optional(Schema.Literals(["left", "right"])),
    clicks: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    x: Schema.Number,
    y: Schema.Number,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies],
})
  .annotate(Tool.Title, "Click on macOS screen")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenComputerUseDisabled);

const ComputerTypeTool = Tool.make("computer_type", {
  description: "Type text into the frontmost macOS window. Respects ~/.local/state/screen.lock.",
  parameters: Schema.Struct({
    text: Schema.String,
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    characters: Schema.Int,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies],
})
  .annotate(Tool.Title, "Type text on macOS")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenComputerUseDisabled);

const ComputerKeyTool = Tool.make("computer_key", {
  description:
    "Press a single key or shortcut (with optional command/shift/option/control modifiers) on macOS.",
  parameters: Schema.Struct({
    key: TrimmedNonEmptyString,
    modifiers: Schema.optional(Schema.Array(KeyModifierSchema)),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
    key: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies],
})
  .annotate(Tool.Title, "Press key on macOS")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenComputerUseDisabled);

const ComputerScrollTool = Tool.make("computer_scroll", {
  description: "Scroll at screen coordinates (x, y) by pixel deltas (deltaY, deltaX) on macOS.",
  parameters: Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    deltaY: Schema.Number,
    deltaX: Schema.optional(Schema.Number),
  }),
  success: Schema.Struct({
    ok: Schema.Literal(true),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...dependencies],
})
  .annotate(Tool.Title, "Scroll on macOS screen")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhenComputerUseDisabled);

export const ComputerUseToolkit = Toolkit.make(
  ComputerScreenInfoTool,
  ComputerScreenshotTool,
  ComputerClickTool,
  ComputerTypeTool,
  ComputerKeyTool,
  ComputerScrollTool,
);

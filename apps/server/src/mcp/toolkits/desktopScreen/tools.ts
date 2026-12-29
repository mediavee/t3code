import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import {
  DesktopControlMode,
  DesktopDisplay,
  DesktopDisplayId,
  DesktopKeyModifier,
  DesktopMouseButton,
  DesktopPermissionStatus,
  DesktopScreenError,
  DesktopScreenMode,
} from "@t3tools/contracts/desktopScreen";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DesktopScreenService from "../../../desktopScreen/DesktopScreenService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  DesktopScreenService.DesktopScreenService,
];

const DesktopScreenToolFailure = Schema.Union([DesktopScreenError, OrchestratorMcpFailure]);

const ComputerScreenInfoOutput = Schema.Struct({
  platform: Schema.String,
  mode: DesktopScreenMode,
  permissions: DesktopPermissionStatus,
  displays: Schema.Array(DesktopDisplay),
  activeDisplayId: Schema.NullOr(DesktopDisplayId),
  controller: DesktopControlMode,
  virtualDisplay: Schema.NullOr(Schema.String),
});

const ComputerScreenshotPayload = Schema.Struct({
  mimeType: Schema.Literal("image/jpeg"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});

const ComputerScreenshotOutput = Schema.Struct({
  displayId: DesktopDisplayId,
  pixelWidth: Schema.Int,
  pixelHeight: Schema.Int,
  logicalWidth: Schema.Int,
  logicalHeight: Schema.Int,
  note: Schema.String,
  screenshot: ComputerScreenshotPayload,
});

const ComputerActionOutput = Schema.Struct({
  ok: Schema.Literal(true),
  displayId: Schema.optionalKey(DesktopDisplayId),
  pixelWidth: Schema.optionalKey(Schema.Int),
  pixelHeight: Schema.optionalKey(Schema.Int),
  logicalWidth: Schema.optionalKey(Schema.Int),
  logicalHeight: Schema.optionalKey(Schema.Int),
  note: Schema.optionalKey(Schema.String),
  screenshot: Schema.optionalKey(ComputerScreenshotPayload),
});

const ComputerScreenInfoTool = Tool.make("computer_screen_info", {
  description:
    "Inspect displays, permissions, active controller, and headless virtualDisplay (e.g. ':99' on Linux Xvfb). Requires Remote Screen enabled and full-access.",
  // Non-empty object schema avoids `anyOf [object, array]` serialization rejected by some providers.
  parameters: Schema.Struct({
    refresh: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Re-query displays and permissions.",
      }),
    ),
  }),
  success: ComputerScreenInfoOutput,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Inspect desktop screen")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const ComputerScreenshotTool = Tool.make("computer_screenshot", {
  description:
    "Capture a desktop JPEG screenshot (up to 1280x800). Pass returned image pixel coords to computer_click/drag/scroll; scaling is automatic.",
  parameters: Schema.Struct({
    displayId: Schema.optionalKey(DesktopDisplayId).annotate({
      description: "Target display id. Defaults to active display.",
    }),
    delayMs: Schema.optionalKey(Schema.Finite).annotate({
      description: "Wait in ms (0-10000) before capture.",
    }),
  }),
  success: ComputerScreenshotOutput,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Capture desktop screenshot")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const ComputerClickTool = Tool.make("computer_click", {
  description:
    "Click, doubleClick, tripleClick, or move (hover) at latest screenshot pixel coords. Set screenshot=true to return the updated screen.",
  parameters: Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    action: Schema.optionalKey(Schema.Literals(["click", "doubleClick", "tripleClick", "move"])),
    button: Schema.optionalKey(DesktopMouseButton),
    modifiers: Schema.optionalKey(Schema.Array(DesktopKeyModifier)),
    displayId: Schema.optionalKey(DesktopDisplayId),
    screenshot: Schema.optionalKey(Schema.Boolean),
    delayMs: Schema.optionalKey(Schema.Finite).annotate({
      description: "Wait ms after action (0-10000; 150 if screenshot)",
    }),
  }),
  success: ComputerActionOutput,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Click or move desktop mouse")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const ComputerDragTool = Tool.make("computer_drag", {
  description:
    "Drag from (fromX, fromY) to (toX, toY) in screenshot pixel coords. Set screenshot=true to return the updated screen.",
  parameters: Schema.Struct({
    fromX: Schema.Finite,
    fromY: Schema.Finite,
    toX: Schema.Finite,
    toY: Schema.Finite,
    button: Schema.optionalKey(DesktopMouseButton),
    displayId: Schema.optionalKey(DesktopDisplayId),
    screenshot: Schema.optionalKey(Schema.Boolean),
    delayMs: Schema.optionalKey(Schema.Finite),
  }),
  success: ComputerActionOutput,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Drag desktop mouse")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const ComputerScrollTool = Tool.make("computer_scroll", {
  description:
    "Scroll at (x, y) in screenshot pixel coords. Positive deltaY scrolls down, negative up; positive deltaX right. Set screenshot=true to return the updated screen.",
  parameters: Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    deltaX: Schema.optionalKey(Schema.Finite),
    deltaY: Schema.Finite,
    displayId: Schema.optionalKey(DesktopDisplayId),
    screenshot: Schema.optionalKey(Schema.Boolean),
    delayMs: Schema.optionalKey(Schema.Finite),
  }),
  success: ComputerActionOutput,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Scroll desktop screen")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const ComputerKeyTool = Tool.make("computer_key", {
  description:
    "Press a key or chord (Enter, Tab, Backspace, Delete, Escape, Space, Arrow*, Home, End, PageUp/Down, F1-F12, or 1 char) with modifiers (meta=Cmd, ctrl, alt, shift). Set screenshot=true to return the updated screen.",
  parameters: Schema.Struct({
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    modifiers: Schema.optionalKey(Schema.Array(DesktopKeyModifier)),
    screenshot: Schema.optionalKey(Schema.Boolean),
    delayMs: Schema.optionalKey(Schema.Finite),
  }),
  success: ComputerActionOutput,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Press desktop key")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const ComputerTypeTool = Tool.make("computer_type", {
  description:
    "Type literal text (1-4096 chars) into the focused window. Use computer_key for Enter, Tab, or shortcuts. Set screenshot=true to return the updated screen.",
  parameters: Schema.Struct({
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    screenshot: Schema.optionalKey(Schema.Boolean),
    delayMs: Schema.optionalKey(Schema.Finite),
  }),
  success: ComputerActionOutput,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Type text on desktop")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const DesktopScreenStandardToolkit = Toolkit.make(ComputerScreenInfoTool);

export const DesktopScreenScreenshotToolkit = Toolkit.make(
  ComputerScreenshotTool,
  ComputerClickTool,
  ComputerDragTool,
  ComputerScrollTool,
  ComputerKeyTool,
  ComputerTypeTool,
);

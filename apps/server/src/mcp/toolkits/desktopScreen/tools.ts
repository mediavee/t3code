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

const ComputerScreenshotOutput = Schema.Struct({
  displayId: DesktopDisplayId,
  pixelWidth: Schema.Int,
  pixelHeight: Schema.Int,
  logicalWidth: Schema.Int,
  logicalHeight: Schema.Int,
  note: Schema.String,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/jpeg"),
    data: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
  }),
});

const ComputerActionOk = Schema.Struct({
  ok: Schema.Literal(true),
});

const ComputerScreenInfoTool = Tool.make("computer_screen_info", {
  description:
    "Inspect this machine's desktop displays, permission status, active controller, and headless virtualDisplay (e.g. ':99' on Linux Xvfb so you can launch GUI apps with DISPLAY=:99). Requires Remote Screen enabled and full-access mode.",
  // Non-empty object schema avoids `anyOf [object, array]` serialization rejected by some providers.
  parameters: Schema.Struct({
    refresh: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Set true to re-query displays and permissions from the host driver.",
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
    "Capture a JPEG screenshot of the host desktop (up to 1280x800). Pass pixel coordinates from this returned image directly to computer_click, computer_drag, and computer_scroll; the server scales them to display coordinates automatically. Requires Remote Screen enabled and full-access mode.",
  parameters: Schema.Struct({
    displayId: Schema.optionalKey(DesktopDisplayId).annotate({
      description: "Target display id from computer_screen_info. Defaults to the active display.",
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

const ComputerClickTool = Tool.make("computer_click", {
  description:
    "Click, double-click, triple-click, or hover on the host desktop using pixel coordinates from your latest computer_screenshot image. Fails immediately if the user takes control.",
  parameters: Schema.Struct({
    x: Schema.Finite.annotate({
      description: "Horizontal pixel coordinate in your latest computer_screenshot image.",
    }),
    y: Schema.Finite.annotate({
      description: "Vertical pixel coordinate in your latest computer_screenshot image.",
    }),
    action: Schema.optionalKey(
      Schema.Literals(["click", "doubleClick", "tripleClick", "move"]),
    ).annotate({
      description: "Pointer action: click (default), doubleClick, tripleClick, or move (hover).",
    }),
    button: Schema.optionalKey(DesktopMouseButton).annotate({
      description: "Mouse button: left (default), right, or middle.",
    }),
    modifiers: Schema.optionalKey(Schema.Array(DesktopKeyModifier)).annotate({
      description: "Optional modifier keys held during the click: shift, ctrl, alt, meta.",
    }),
    displayId: Schema.optionalKey(DesktopDisplayId),
  }),
  success: ComputerActionOk,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Click or move desktop mouse")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

const ComputerDragTool = Tool.make("computer_drag", {
  description:
    "Drag smoothly from (fromX, fromY) to (toX, toY) using pixel coordinates from your latest computer_screenshot image (for selecting text, moving windows, or dragging sliders).",
  parameters: Schema.Struct({
    fromX: Schema.Finite,
    fromY: Schema.Finite,
    toX: Schema.Finite,
    toY: Schema.Finite,
    button: Schema.optionalKey(DesktopMouseButton),
    displayId: Schema.optionalKey(DesktopDisplayId),
  }),
  success: ComputerActionOk,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Drag desktop mouse")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

const ComputerScrollTool = Tool.make("computer_scroll", {
  description:
    "Scroll at (x, y) in your latest computer_screenshot pixel coordinates. Sign convention: positive deltaY scrolls DOWN (content moves up); negative deltaY scrolls UP; positive deltaX scrolls RIGHT; negative deltaX scrolls LEFT.",
  parameters: Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    deltaX: Schema.optionalKey(Schema.Finite),
    deltaY: Schema.Finite.annotate({
      description: "Positive scrolls down (e.g. 240); negative scrolls up (e.g. -240).",
    }),
    displayId: Schema.optionalKey(DesktopDisplayId),
  }),
  success: ComputerActionOk,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Scroll desktop screen")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

const ComputerKeyTool = Tool.make("computer_key", {
  description:
    "Press a key or shortcut chord (case-insensitive). Valid keys: Enter, Tab, Backspace, Delete, Escape, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp, PageDown, F1-F12, or a single character (e.g. 'c', 'v', 'l', 'a'). Combine with modifiers (meta for Cmd on macOS, ctrl, alt, shift).",
  parameters: Schema.Struct({
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    modifiers: Schema.optionalKey(Schema.Array(DesktopKeyModifier)),
  }),
  success: ComputerActionOk,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Press desktop key")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

const ComputerTypeTool = Tool.make("computer_type", {
  description:
    "Type literal text into the focused desktop window (up to 4096 characters). Use computer_key for Enter, Tab, or shortcuts.",
  parameters: Schema.Struct({
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  success: ComputerActionOk,
  failure: DesktopScreenToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Type text on desktop")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDesktopScreenOff);

export const DesktopScreenStandardToolkit = Toolkit.make(
  ComputerScreenInfoTool,
  ComputerClickTool,
  ComputerDragTool,
  ComputerScrollTool,
  ComputerKeyTool,
  ComputerTypeTool,
);

export const DesktopScreenScreenshotToolkit = Toolkit.make(ComputerScreenshotTool);

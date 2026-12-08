import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DesktopDisplayId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type DesktopDisplayId = typeof DesktopDisplayId.Type;

export const DesktopDisplay = Schema.Struct({
  id: DesktopDisplayId,
  name: Schema.String.check(Schema.isMaxLength(256)),
  isPrimary: Schema.Boolean,
  logicalWidth: PositiveInt,
  logicalHeight: PositiveInt,
  pixelWidth: PositiveInt,
  pixelHeight: PositiveInt,
  originX: Schema.Int,
  originY: Schema.Int,
  scaleFactor: Schema.Finite.check(Schema.isGreaterThan(0)),
  /** Set on headless Linux when the driver spawned a virtual Xvfb display (e.g. `:99`). */
  virtualDisplay: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type DesktopDisplay = typeof DesktopDisplay.Type;

export const DesktopPermissionState = Schema.Literals(["granted", "denied", "unknown"]);
export type DesktopPermissionState = typeof DesktopPermissionState.Type;

export const DesktopPermissionStatus = Schema.Struct({
  screenRecording: DesktopPermissionState,
  accessibility: DesktopPermissionState,
});
export type DesktopPermissionStatus = typeof DesktopPermissionStatus.Type;

export const DesktopControlMode = Schema.Literals(["unclaimed", "agent", "human"]);
export type DesktopControlMode = typeof DesktopControlMode.Type;

export const DesktopScreenMode = Schema.Literals(["physical", "virtual"]);
export type DesktopScreenMode = typeof DesktopScreenMode.Type;

export const DesktopMouseButton = Schema.Literals(["left", "right", "middle"]);
export type DesktopMouseButton = typeof DesktopMouseButton.Type;

export const DesktopKeyModifier = Schema.Literals(["shift", "ctrl", "alt", "meta"]);
export type DesktopKeyModifier = typeof DesktopKeyModifier.Type;

/**
 * Scroll sign convention shared across Web UI, MCP tools, macOS driver, and Linux driver:
 * positive `deltaY` scrolls DOWN (content moves up, matching DOM `WheelEvent.deltaY`);
 * negative `deltaY` scrolls UP; positive `deltaX` scrolls RIGHT; negative `deltaX` scrolls LEFT.
 */
export const DesktopScreenInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("mouse"),
    action: Schema.Literals(["move", "down", "up", "click", "doubleClick", "tripleClick"]),
    x: Schema.Finite,
    y: Schema.Finite,
    button: Schema.optionalKey(DesktopMouseButton),
    modifiers: Schema.optionalKey(Schema.Array(DesktopKeyModifier)),
    displayId: Schema.optionalKey(DesktopDisplayId),
  }),
  Schema.Struct({
    type: Schema.Literal("drag"),
    fromX: Schema.Finite,
    fromY: Schema.Finite,
    toX: Schema.Finite,
    toY: Schema.Finite,
    button: Schema.optionalKey(DesktopMouseButton),
    displayId: Schema.optionalKey(DesktopDisplayId),
  }),
  Schema.Struct({
    type: Schema.Literal("scroll"),
    x: Schema.Finite,
    y: Schema.Finite,
    deltaX: Schema.Finite,
    deltaY: Schema.Finite,
    displayId: Schema.optionalKey(DesktopDisplayId),
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    action: Schema.Literals(["down", "up", "press"]),
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    modifiers: Schema.optionalKey(Schema.Array(DesktopKeyModifier)),
  }),
  Schema.Struct({
    type: Schema.Literal("type"),
    text: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({ type: Schema.Literal("releaseAll") }),
  Schema.Struct({ type: Schema.Literal("takeControl") }),
  Schema.Struct({ type: Schema.Literal("handBack") }),
  Schema.Struct({ type: Schema.Literal("recheckPermissions") }),
  Schema.Struct({
    type: Schema.Literal("selectDisplay"),
    displayId: DesktopDisplayId,
  }),
]);
export type DesktopScreenInput = typeof DesktopScreenInput.Type;

export const DesktopScreenAgentCursorEvent = Schema.Struct({
  type: Schema.Literal("agentCursor"),
  x: Schema.Finite,
  y: Schema.Finite,
  displayId: DesktopDisplayId,
  action: Schema.Literals(["move", "click", "doubleClick", "tripleClick", "scroll", "drag"]),
  timestampMs: Schema.Finite,
});
export type DesktopScreenAgentCursorEvent = typeof DesktopScreenAgentCursorEvent.Type;

export const DesktopScreenControlEvent = Schema.Struct({
  type: Schema.Literal("control"),
  mode: DesktopControlMode,
  controller: Schema.Literals(["you", "another-viewer", "agent", "unclaimed"]),
  canOperate: Schema.Boolean,
});
export type DesktopScreenControlEvent = typeof DesktopScreenControlEvent.Type;

export const DesktopScreenViewportEvent = Schema.Struct({
  type: Schema.Literal("viewport"),
  displayId: DesktopDisplayId,
  logicalWidth: PositiveInt,
  logicalHeight: PositiveInt,
  pixelWidth: PositiveInt,
  pixelHeight: PositiveInt,
  scaleFactor: Schema.Finite,
});
export type DesktopScreenViewportEvent = typeof DesktopScreenViewportEvent.Type;

export const DesktopScreenDisplaysEvent = Schema.Struct({
  type: Schema.Literal("displays"),
  displays: Schema.Array(DesktopDisplay),
  activeDisplayId: Schema.NullOr(DesktopDisplayId),
});
export type DesktopScreenDisplaysEvent = typeof DesktopScreenDisplaysEvent.Type;

export const DesktopScreenPermissionsEvent = Schema.Struct({
  type: Schema.Literal("permissions"),
  permissions: DesktopPermissionStatus,
});
export type DesktopScreenPermissionsEvent = typeof DesktopScreenPermissionsEvent.Type;

export const DesktopScreenErrorEvent = Schema.Struct({
  type: Schema.Literal("error"),
  code: Schema.String,
  message: Schema.String,
});
export type DesktopScreenErrorEvent = typeof DesktopScreenErrorEvent.Type;

export const DesktopScreenServerEvent = Schema.Union([
  DesktopScreenControlEvent,
  DesktopScreenViewportEvent,
  DesktopScreenDisplaysEvent,
  DesktopScreenPermissionsEvent,
  DesktopScreenAgentCursorEvent,
  DesktopScreenErrorEvent,
]);
export type DesktopScreenServerEvent = typeof DesktopScreenServerEvent.Type;

export const DESKTOP_STREAM_DISABLED_CLOSE_CODE = 4403;
export const DESKTOP_STREAM_UNAVAILABLE_CLOSE_CODE = 4404;

export class DesktopScreenDisabledError extends Schema.TaggedError<DesktopScreenDisabledError>()(
  "DesktopScreenDisabledError",
  {
    message: Schema.String,
  },
) {}

export class DesktopScreenUnavailableError extends Schema.TaggedError<DesktopScreenUnavailableError>()(
  "DesktopScreenUnavailableError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class DesktopScreenPermissionError extends Schema.TaggedError<DesktopScreenPermissionError>()(
  "DesktopScreenPermissionError",
  {
    missing: Schema.Array(Schema.Literals(["screenRecording", "accessibility"])),
    message: Schema.String,
  },
) {}

export class DesktopScreenControlInterruptedError extends Schema.TaggedError<DesktopScreenControlInterruptedError>()(
  "DesktopScreenControlInterruptedError",
  {
    message: Schema.String,
    reason: Schema.Literals(["humanTookControl", "closed", "interrupted"]),
  },
) {}

export class DesktopScreenDriverError extends Schema.TaggedError<DesktopScreenDriverError>()(
  "DesktopScreenDriverError",
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export const DesktopScreenError = Schema.Union([
  DesktopScreenDisabledError,
  DesktopScreenUnavailableError,
  DesktopScreenPermissionError,
  DesktopScreenControlInterruptedError,
  DesktopScreenDriverError,
]);
export type DesktopScreenError = typeof DesktopScreenError.Type;

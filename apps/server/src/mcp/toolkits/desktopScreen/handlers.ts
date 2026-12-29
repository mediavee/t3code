import * as Effect from "effect/Effect";

import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DesktopScreenService from "../../../desktopScreen/DesktopScreenService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { DesktopScreenScreenshotToolkit, DesktopScreenStandardToolkit } from "./tools.ts";

const requireComputerAccess = Effect.gen(function* () {
  const loaded = yield* loadCaller();
  if (loaded.limits.runtimeMode !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Remote Screen tools require Full access mode.",
    });
  }
  const service = yield* DesktopScreenService.DesktopScreenService;
  return {
    agentId: loaded.caller?.id ?? loaded.scope.client?.sessionId ?? "agent",
    service,
  };
});

const formatScreenshotFields = (result: DesktopScreenService.AgentScreenshotResult) => ({
  displayId: result.displayId,
  pixelWidth: result.pixelWidth,
  pixelHeight: result.pixelHeight,
  logicalWidth: result.logicalWidth,
  logicalHeight: result.logicalHeight,
  note: `Image size is ${result.pixelWidth}x${result.pixelHeight} (display ${result.logicalWidth}x${result.logicalHeight}). Pass coordinates in [0..${result.pixelWidth - 1}, 0..${result.pixelHeight - 1}] to computer_click, computer_drag, and computer_scroll.`,
  screenshot: {
    mimeType: result.mimeType,
    data: Buffer.from(result.data).toString("base64"),
    width: result.pixelWidth,
    height: result.pixelHeight,
  },
});

const formatActionOutput = (result: DesktopScreenService.AgentActionResult) =>
  result.screenshot
    ? { ok: true as const, ...formatScreenshotFields(result.screenshot) }
    : result.note
      ? { ok: true as const, note: result.note }
      : { ok: true as const };

export const layerStandard = McpToolAccess.toLayer(DesktopScreenStandardToolkit, {
  computer_screen_info: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { agentId, service } = yield* requireComputerAccess;
      return yield* service.agentScreenInfo(agentId, { refresh: input.refresh === true });
    }),
  ),
});

export const layerScreenshot = McpToolAccess.toLayer(DesktopScreenScreenshotToolkit, {
  computer_screenshot: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { agentId, service } = yield* requireComputerAccess;
      const result = yield* service.agentScreenshot(agentId, {
        displayId: input.displayId,
        delayMs: input.delayMs,
      });
      return formatScreenshotFields(result);
    }),
  ),
  computer_click: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { agentId, service } = yield* requireComputerAccess;
      const shot = yield* service.agentMouse(agentId, {
        action: input.action ?? "click",
        x: input.x,
        y: input.y,
        button: input.button,
        modifiers: input.modifiers,
        displayId: input.displayId,
        screenshot: input.screenshot,
        delayMs: input.delayMs,
      });
      return formatActionOutput(shot);
    }),
  ),
  computer_drag: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { agentId, service } = yield* requireComputerAccess;
      const shot = yield* service.agentDrag(agentId, {
        fromX: input.fromX,
        fromY: input.fromY,
        toX: input.toX,
        toY: input.toY,
        button: input.button,
        displayId: input.displayId,
        screenshot: input.screenshot,
        delayMs: input.delayMs,
      });
      return formatActionOutput(shot);
    }),
  ),
  computer_scroll: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { agentId, service } = yield* requireComputerAccess;
      const shot = yield* service.agentScroll(agentId, {
        x: input.x,
        y: input.y,
        deltaX: input.deltaX ?? 0,
        deltaY: input.deltaY,
        displayId: input.displayId,
        screenshot: input.screenshot,
        delayMs: input.delayMs,
      });
      return formatActionOutput(shot);
    }),
  ),
  computer_key: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { agentId, service } = yield* requireComputerAccess;
      const shot = yield* service.agentKey(agentId, {
        key: input.key,
        modifiers: input.modifiers,
        screenshot: input.screenshot,
        delayMs: input.delayMs,
      });
      return formatActionOutput(shot);
    }),
  ),
  computer_type: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { agentId, service } = yield* requireComputerAccess;
      const shot = yield* service.agentType(agentId, {
        text: input.text,
        screenshot: input.screenshot,
        delayMs: input.delayMs,
      });
      return formatActionOutput(shot);
    }),
  ),
});

// oxlint-disable effecttsgo/global-timers -- This browser and WebView transport runs without an Effect runtime.

import {
  DESKTOP_STREAM_DISABLED_CLOSE_CODE,
  DESKTOP_STREAM_UNAVAILABLE_CLOSE_CODE,
  type DesktopDisplay,
  type DesktopDisplayId,
  type DesktopPermissionStatus,
  type DesktopScreenAgentCursorEvent,
  type DesktopScreenControlEvent,
  type DesktopScreenErrorEvent,
  type DesktopScreenInput,
  type DesktopScreenViewportEvent,
} from "@t3tools/contracts/desktopScreen";
import { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";

export const DESKTOP_STREAM_BASE_PATH = "/api/desktop-stream";

export interface DesktopScreenStreamTarget {
  readonly access: DeviceHubAccess;
  readonly displayId?: DesktopDisplayId | undefined;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality?: number | undefined;
  readonly maxFps?: number | undefined;
  readonly interactive?: boolean | undefined;
  readonly paused?: boolean | undefined;
}

export interface DesktopScreenDisplaysUpdate {
  readonly displays: ReadonlyArray<DesktopDisplay>;
  readonly activeDisplayId: DesktopDisplayId | null;
}

export interface DesktopScreenStreamEvents {
  readonly onFrame: (jpeg: ArrayBuffer) => void;
  readonly onViewport?: (viewport: DesktopScreenViewportEvent) => void;
  readonly onDisplays?: (update: DesktopScreenDisplaysUpdate) => void;
  readonly onPermissions?: (permissions: DesktopPermissionStatus) => void;
  readonly onControl?: (control: DesktopScreenControlEvent) => void;
  readonly onAgentCursor?: (cursor: DesktopScreenAgentCursorEvent) => void;
  readonly onError?: (error: DesktopScreenErrorEvent) => void;
  readonly onConnectedChange: (connected: boolean) => void;
  /** The upgrade was refused; refresh access and start a new client. */
  readonly onUnauthorized: () => void;
  /** Remote screen is turned off on this environment (`4403`). */
  readonly onDisabled?: (message: string) => void;
  /** Driver is unavailable on this environment (`4404`). */
  readonly onUnavailable?: (message: string) => void;
}

export interface DesktopScreenStreamClient {
  readonly send: (input: DesktopScreenInput) => boolean;
  readonly setPaused: (paused: boolean) => void;
  readonly stop: () => void;
}

const ACK_MESSAGE = JSON.stringify({ type: "ack" });
const PAUSE_MESSAGE = JSON.stringify({ type: "pause" });
const RESUME_MESSAGE = JSON.stringify({ type: "resume" });

const isPermissionState = (value: unknown): value is DesktopPermissionStatus["screenRecording"] =>
  value === "granted" || value === "denied" || value === "unknown";

const isDesktopDisplay = (value: unknown): value is DesktopDisplay =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Record<string, unknown>).id === "string" &&
  typeof (value as Record<string, unknown>).name === "string" &&
  typeof (value as Record<string, unknown>).isPrimary === "boolean" &&
  typeof (value as Record<string, unknown>).logicalWidth === "number" &&
  typeof (value as Record<string, unknown>).logicalHeight === "number" &&
  typeof (value as Record<string, unknown>).pixelWidth === "number" &&
  typeof (value as Record<string, unknown>).pixelHeight === "number" &&
  typeof (value as Record<string, unknown>).originX === "number" &&
  typeof (value as Record<string, unknown>).originY === "number" &&
  typeof (value as Record<string, unknown>).scaleFactor === "number";

export function createDesktopScreenStreamClient(
  target: DesktopScreenStreamTarget,
  events: DesktopScreenStreamEvents,
): DesktopScreenStreamClient {
  let paused = target.paused === true;
  const streamUrl = () => {
    const query = new URLSearchParams({
      maxWidth: String(Math.max(320, Math.round(target.maxWidth))),
      maxHeight: String(Math.max(200, Math.round(target.maxHeight))),
    });
    if (target.displayId) query.set("displayId", target.displayId);
    if (target.quality !== undefined) query.set("quality", String(Math.round(target.quality)));
    if (target.maxFps !== undefined) query.set("maxFps", String(Math.round(target.maxFps)));
    if (target.interactive === false) query.set("interactive", "false");
    if (paused) query.set("paused", "true");
    return withDeviceHubQuery(`${target.access.wsBase}/ws?${query.toString()}`, target.access);
  };

  let stopped = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let control: DesktopScreenControlEvent | null = null;
  let pausedFrame: ArrayBuffer | null = null;
  let lastErrorMessage = "";

  const connect = () => {
    if (stopped) return;
    const connectedPaused = paused;
    const ws = new WebSocket(streamUrl());
    ws.binaryType = "arraybuffer";
    socket = ws;
    let opened = false;

    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      opened = true;
      if (paused !== connectedPaused) ws.send(paused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      events.onConnectedChange(true);
    });

    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        failures = 0;
        ws.send(ACK_MESSAGE);
        // An empty message is the server's RTT latency probe.
        if (event.data.byteLength === 0) return;
        if (paused) pausedFrame = event.data;
        else events.onFrame(event.data);
        return;
      }
      if (typeof event.data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof raw !== "object" || raw === null) return;
      const msg = raw as Record<string, unknown>;
      switch (msg.type) {
        case "control":
          if (
            (msg.mode === "unclaimed" || msg.mode === "agent" || msg.mode === "human") &&
            (msg.controller === "you" ||
              msg.controller === "another-viewer" ||
              msg.controller === "agent" ||
              msg.controller === "unclaimed") &&
            typeof msg.canOperate === "boolean"
          ) {
            const nextControl: DesktopScreenControlEvent = {
              type: "control",
              mode: msg.mode,
              controller: msg.controller,
              canOperate: msg.canOperate,
            };
            control = nextControl;
            events.onControl?.(nextControl);
          }
          break;
        case "viewport":
          if (
            typeof msg.displayId === "string" &&
            typeof msg.logicalWidth === "number" &&
            typeof msg.logicalHeight === "number" &&
            typeof msg.pixelWidth === "number" &&
            typeof msg.pixelHeight === "number" &&
            typeof msg.scaleFactor === "number"
          ) {
            failures = 0;
            events.onViewport?.({
              type: "viewport",
              displayId: msg.displayId as DesktopDisplayId,
              logicalWidth: msg.logicalWidth,
              logicalHeight: msg.logicalHeight,
              pixelWidth: msg.pixelWidth,
              pixelHeight: msg.pixelHeight,
              scaleFactor: msg.scaleFactor,
            });
          }
          break;
        case "displays":
          if (
            Array.isArray(msg.displays) &&
            msg.displays.every(isDesktopDisplay) &&
            (msg.activeDisplayId === null || typeof msg.activeDisplayId === "string")
          ) {
            events.onDisplays?.({
              displays: msg.displays,
              activeDisplayId: msg.activeDisplayId as DesktopDisplayId | null,
            });
          }
          break;
        case "permissions": {
          const perms = msg.permissions as Record<string, unknown> | undefined;
          if (
            perms &&
            isPermissionState(perms.screenRecording) &&
            isPermissionState(perms.accessibility)
          ) {
            events.onPermissions?.({
              screenRecording: perms.screenRecording,
              accessibility: perms.accessibility,
            });
          }
          break;
        }
        case "agentCursor":
          if (
            typeof msg.x === "number" &&
            typeof msg.y === "number" &&
            typeof msg.displayId === "string" &&
            (msg.action === "move" ||
              msg.action === "click" ||
              msg.action === "doubleClick" ||
              msg.action === "tripleClick" ||
              msg.action === "scroll" ||
              msg.action === "drag") &&
            typeof msg.timestampMs === "number"
          ) {
            events.onAgentCursor?.({
              type: "agentCursor",
              x: msg.x,
              y: msg.y,
              displayId: msg.displayId as DesktopDisplayId,
              action: msg.action,
              timestampMs: msg.timestampMs,
            });
          }
          break;
        case "error":
          if (typeof msg.code === "string" && typeof msg.message === "string") {
            lastErrorMessage = msg.message;
            events.onError?.({ type: "error", code: msg.code, message: msg.message });
          }
          break;
      }
    });

    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      socket = null;
      control = null;
      pausedFrame = null;
      if (opened) events.onConnectedChange(false);
      if (stopped) return;
      if (event.code === DESKTOP_STREAM_DISABLED_CLOSE_CODE) {
        stopped = true;
        events.onDisabled?.(lastErrorMessage || event.reason || "Remote screen is disabled.");
        return;
      }
      if (event.code === DESKTOP_STREAM_UNAVAILABLE_CLOSE_CODE) {
        stopped = true;
        events.onUnavailable?.(lastErrorMessage || event.reason || "Remote screen is unavailable.");
        return;
      }
      if (event.code === 1008 || event.code === 4401 || (!opened && event.code === 1006)) {
        stopped = true;
        events.onUnauthorized();
        return;
      }
      retryTimer = setTimeout(connect, Math.min(500 * 2 ** failures++, 10_000));
    });

    ws.addEventListener("error", () => ws.close());
  };

  connect();

  return {
    send: (input) => {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      if (input.type === "selectDisplay" || input.type === "recheckPermissions") {
        socket.send(JSON.stringify(input));
        return true;
      }
      if (!control?.canOperate) return false;
      if (
        input.type !== "takeControl" &&
        input.type !== "handBack" &&
        control.controller !== "you"
      ) {
        return false;
      }
      socket.send(JSON.stringify(input));
      return true;
    },
    setPaused: (nextPaused) => {
      if (stopped || paused === nextPaused) return;
      paused = nextPaused;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(nextPaused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      }
      const frame = pausedFrame;
      pausedFrame = null;
      if (!nextPaused && frame) events.onFrame(frame);
    },
    stop: () => {
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      const ws = socket;
      socket = null;
      control = null;
      pausedFrame = null;
      ws?.close();
    },
  };
}

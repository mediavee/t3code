import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  type DesktopControlMode,
  type DesktopDisplay,
  type DesktopDisplayId,
  type DesktopKeyModifier,
  type DesktopMouseButton,
  type DesktopPermissionStatus,
  DesktopScreenControlInterruptedError,
  DesktopScreenDisabledError,
  DesktopScreenDriverError,
  DesktopScreenError,
  type DesktopScreenInput,
  type DesktopScreenMode,
  DesktopScreenPermissionError,
} from "@t3tools/contracts/desktopScreen";
import * as ServerSettings from "../serverSettings.ts";
import { BrowserControlInterrupted, SessionControl } from "../preview/SessionControl.ts";
import {
  DesktopDriver,
  type DesktopDriverSession,
  type DesktopFrame,
  type DesktopStreamOptions,
} from "./DesktopDriver.ts";

const DEFAULT_IDLE_DRIVER_SHUTDOWN_DELAY = Duration.seconds(60);
const AGENT_ACTIVE_BADGE_HOLD_DELAY = Duration.seconds(2);
const DEFAULT_MAX_WIDTH = 1280;
const DEFAULT_MAX_HEIGHT = 800;
const MAX_STREAM_WIDTH = 1920;
const MAX_STREAM_HEIGHT = 1200;
const DEFAULT_QUALITY = 60;
const DEFAULT_MAX_FPS = 18;
const AGENT_SCREENSHOT_MAX_WIDTH = 1280;
const AGENT_SCREENSHOT_MAX_HEIGHT = 800;
const AGENT_SCREENSHOT_QUALITY = 75;
const DEFAULT_ACTION_SCREENSHOT_DELAY_MS = 150;
const MAX_AGENT_DELAY_MS = 10_000;

const clampDelayMs = (value: number | undefined, fallback: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(MAX_AGENT_DELAY_MS, Math.round(value)));
};

const UNKNOWN_PERMISSIONS: DesktopPermissionStatus = {
  screenRecording: "unknown",
  accessibility: "unknown",
};

export type DesktopScreenViewerEvent =
  | {
      readonly _tag: "control";
      readonly mode: DesktopControlMode;
      readonly controller: "you" | "another-viewer" | "agent" | "unclaimed";
      readonly canOperate: boolean;
    }
  | {
      readonly _tag: "viewport";
      readonly displayId: DesktopDisplayId;
      readonly logicalWidth: number;
      readonly logicalHeight: number;
      readonly pixelWidth: number;
      readonly pixelHeight: number;
      readonly scaleFactor: number;
    }
  | {
      readonly _tag: "displays";
      readonly displays: ReadonlyArray<DesktopDisplay>;
      readonly activeDisplayId: DesktopDisplayId | null;
    }
  | {
      readonly _tag: "permissions";
      readonly permissions: DesktopPermissionStatus;
    }
  | {
      readonly _tag: "agentCursor";
      readonly x: number;
      readonly y: number;
      readonly displayId: DesktopDisplayId;
      readonly action: "move" | "click" | "doubleClick" | "tripleClick" | "scroll" | "drag";
      readonly timestampMs: number;
    }
  | {
      readonly _tag: "error";
      readonly code: string;
      readonly message: string;
    }
  | { readonly _tag: "disabled" };

export interface DesktopScreenViewerHandle {
  readonly viewerId: string;
  readonly events: Queue.Dequeue<DesktopScreenViewerEvent>;
  readonly frames: Queue.Dequeue<Uint8Array>;
  readonly input: (input: DesktopScreenInput) => Effect.Effect<void, DesktopScreenError>;
  readonly setPaused: (paused: boolean) => Effect.Effect<void>;
}

export interface AttachDesktopViewerOptions {
  readonly canOperate: boolean;
  readonly displayId?: DesktopDisplayId | undefined;
  readonly maxWidth?: number | undefined;
  readonly maxHeight?: number | undefined;
  readonly quality?: number | undefined;
  readonly maxFps?: number | undefined;
  readonly paused?: boolean | undefined;
}

export interface AgentScreenshotResult {
  readonly data: Uint8Array;
  readonly mimeType: "image/jpeg";
  readonly displayId: DesktopDisplayId;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

export interface AgentActionResult {
  readonly screenshot?: AgentScreenshotResult | undefined;
  readonly note?: string | undefined;
}

export interface DesktopScreenServiceShape {
  readonly attachViewer: (
    options: AttachDesktopViewerOptions,
  ) => Effect.Effect<DesktopScreenViewerHandle, DesktopScreenError, Scope.Scope>;
  readonly agentScreenInfo: (
    agentId: string,
    options?: { readonly refresh?: boolean | undefined },
  ) => Effect.Effect<
    {
      readonly platform: string;
      readonly mode: DesktopScreenMode;
      readonly permissions: DesktopPermissionStatus;
      readonly displays: ReadonlyArray<DesktopDisplay>;
      readonly activeDisplayId: DesktopDisplayId | null;
      readonly controller: DesktopControlMode;
      readonly virtualDisplay: string | null;
    },
    DesktopScreenError
  >;
  readonly agentScreenshot: (
    agentId: string,
    options?: {
      readonly displayId?: DesktopDisplayId | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => Effect.Effect<AgentScreenshotResult, DesktopScreenError>;
  readonly agentMouse: (
    agentId: string,
    input: {
      readonly action: "move" | "click" | "doubleClick" | "tripleClick";
      readonly x: number;
      readonly y: number;
      readonly button?: DesktopMouseButton | undefined;
      readonly modifiers?: ReadonlyArray<DesktopKeyModifier> | undefined;
      readonly displayId?: DesktopDisplayId | undefined;
      readonly screenshot?: boolean | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => Effect.Effect<AgentActionResult, DesktopScreenError>;
  readonly agentDrag: (
    agentId: string,
    input: {
      readonly fromX: number;
      readonly fromY: number;
      readonly toX: number;
      readonly toY: number;
      readonly button?: DesktopMouseButton | undefined;
      readonly displayId?: DesktopDisplayId | undefined;
      readonly screenshot?: boolean | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => Effect.Effect<AgentActionResult, DesktopScreenError>;
  readonly agentScroll: (
    agentId: string,
    input: {
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly displayId?: DesktopDisplayId | undefined;
      readonly screenshot?: boolean | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => Effect.Effect<AgentActionResult, DesktopScreenError>;
  readonly agentKey: (
    agentId: string,
    input: {
      readonly key: string;
      readonly modifiers?: ReadonlyArray<DesktopKeyModifier> | undefined;
      readonly screenshot?: boolean | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => Effect.Effect<AgentActionResult, DesktopScreenError>;
  readonly agentType: (
    agentId: string,
    input: {
      readonly text: string;
      readonly screenshot?: boolean | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => Effect.Effect<AgentActionResult, DesktopScreenError>;
}

export class DesktopScreenService extends Context.Service<
  DesktopScreenService,
  DesktopScreenServiceShape
>()("t3/desktopScreen/DesktopScreenService") {}

interface ActiveViewer {
  readonly id: string;
  readonly canOperate: boolean;
  readonly events: Queue.Queue<DesktopScreenViewerEvent>;
  readonly frames: Queue.Queue<Uint8Array>;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
  readonly maxFps: number;
  paused: boolean;
}

interface AgentFrameMapping {
  readonly displayId: DesktopDisplayId;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

interface RunningDriver {
  readonly scope: Scope.Closeable;
  readonly session: DesktopDriverSession;
  readonly pumpFiber: Fiber.Fiber<void, never>;
  readonly exitWatchFiber: Fiber.Fiber<void, never>;
}

const isDesktopScreenError = Schema.is(DesktopScreenError);
const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);

const mapControlError = (error: unknown): DesktopScreenError => {
  if (isBrowserControlInterrupted(error)) {
    return new DesktopScreenControlInterruptedError({
      message:
        error.reason === "closed"
          ? "The desktop screen session was closed."
          : "The user currently has control of the screen. Stop retrying computer_* actions, wait for the user to hand back control (you can check controller via computer_screen_info), or ask the user.",
      reason: error.reason === "closed" ? "closed" : "humanTookControl",
    });
  }
  if (isDesktopScreenError(error)) {
    return error;
  }
  return new DesktopScreenControlInterruptedError({
    message: error instanceof Error ? error.message : String(error),
    reason: "interrupted",
  });
};

const isScreenRecordingPermissionFailure = (message: string): boolean =>
  /\bTCC\b|screen recording|declined|autorisation|permission/i.test(message);

export const makeLayer = (options?: {
  readonly idleShutdownDelay?: Duration.Input | undefined;
}): Layer.Layer<
  DesktopScreenService,
  never,
  DesktopDriver | ServerSettings.ServerSettingsService
> =>
  Layer.effect(
    DesktopScreenService,
    Effect.gen(function* () {
      const driver = yield* DesktopDriver;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const serviceScope = yield* Effect.scope;
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const lock = yield* Semaphore.make(1);
      const agentLock = yield* Semaphore.make(1);
      const idleShutdownDelay =
        options?.idleShutdownDelay !== undefined
          ? Duration.fromInputUnsafe(options.idleShutdownDelay)
          : DEFAULT_IDLE_DRIVER_SHUTDOWN_DELAY;

      let running: RunningDriver | null = null;
      let idleShutdownFiber: Fiber.Fiber<void, never> | null = null;
      let agentBadgeClearFiber: Fiber.Fiber<void, never> | null = null;
      let displays: ReadonlyArray<DesktopDisplay> = [];
      let permissions: DesktopPermissionStatus = UNKNOWN_PERMISSIONS;
      let activeDisplayId: DesktopDisplayId | null = null;
      let streamConfig: DesktopStreamOptions | null = null;
      let streaming = false;
      let latestFrame: DesktopFrame | null = null;
      let activeAgentId: string | null = null;
      let nextViewerSeq = 1;

      const viewers = new Map<string, ActiveViewer>();
      const lastAgentFrameByAgent = new Map<string, AgentFrameMapping>();
      const takeoverListeners = new Set<() => void>();

      const control = new SessionControl(null, () => {
        if (control.controller !== null && activeAgentId !== null) {
          activeAgentId = null;
        }
        if (control.controller !== null || !control.isOpen) {
          for (const listener of takeoverListeners) {
            listener();
          }
        }
        broadcastControl();
      });

      const controllerInfo = () => {
        const owner = control.controller;
        if (owner !== null) {
          return { mode: "human" as const, viewerId: owner };
        }
        if (activeAgentId !== null) {
          return { mode: "agent" as const, viewerId: null };
        }
        return { mode: "unclaimed" as const, viewerId: null };
      };

      const controlEventForViewer = (viewer: ActiveViewer): DesktopScreenViewerEvent => {
        const info = controllerInfo();
        const controller =
          info.mode === "human"
            ? info.viewerId === viewer.id
              ? ("you" as const)
              : ("another-viewer" as const)
            : info.mode === "agent"
              ? ("agent" as const)
              : ("unclaimed" as const);
        return {
          _tag: "control",
          mode: info.mode,
          controller,
          canOperate: viewer.canOperate,
        };
      };

      const broadcastEvent = (event: DesktopScreenViewerEvent) => {
        for (const viewer of viewers.values()) {
          Queue.offerUnsafe(viewer.events, event);
        }
      };

      const broadcastControl = () => {
        for (const viewer of viewers.values()) {
          Queue.offerUnsafe(viewer.events, controlEventForViewer(viewer));
        }
      };

      const viewportForFrame = (frame: DesktopFrame): DesktopScreenViewerEvent => ({
        _tag: "viewport",
        displayId: frame.displayId,
        logicalWidth: frame.logicalWidth,
        logicalHeight: frame.logicalHeight,
        pixelWidth: frame.pixelWidth,
        pixelHeight: frame.pixelHeight,
        scaleFactor:
          frame.logicalWidth > 0 ? Number((frame.pixelWidth / frame.logicalWidth).toFixed(2)) : 1,
      });

      const cancelIdleShutdown = Effect.gen(function* () {
        if (idleShutdownFiber !== null) {
          const fiber = idleShutdownFiber;
          idleShutdownFiber = null;
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
      });

      const cancelAgentBadgeClear = Effect.gen(function* () {
        if (agentBadgeClearFiber !== null) {
          const fiber = agentBadgeClearFiber;
          agentBadgeClearFiber = null;
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
      });

      const scheduleAgentBadgeClear = Effect.gen(function* () {
        yield* cancelAgentBadgeClear;
        agentBadgeClearFiber = yield* Effect.sleep(AGENT_ACTIVE_BADGE_HOLD_DELAY).pipe(
          Effect.andThen(
            Effect.sync(() => {
              agentBadgeClearFiber = null;
              if (activeAgentId !== null) {
                activeAgentId = null;
                broadcastControl();
              }
            }),
          ),
          Effect.forkIn(serviceScope),
        );
      });

      const stopDriverUnlocked = Effect.fn("DesktopScreenService.stopDriverUnlocked")(
        function* (stopOptions?: { readonly fromIdleTimer?: boolean }) {
          if (stopOptions?.fromIdleTimer) {
            idleShutdownFiber = null;
          } else {
            yield* cancelIdleShutdown;
          }
          yield* cancelAgentBadgeClear;
          if (running === null) return;
          const current = running;
          running = null;
          streaming = false;
          streamConfig = null;
          latestFrame = null;
          activeAgentId = null;
          yield* Fiber.interrupt(current.exitWatchFiber).pipe(Effect.ignore);
          yield* Fiber.interrupt(current.pumpFiber).pipe(Effect.ignore);
          yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
        },
      );

      // Must be called while holding `lock`.
      const scheduleIdleShutdownUnlocked = Effect.gen(function* () {
        if (viewers.size > 0 || running === null) return;
        // Virtual Xvfb sessions host long-lived GUI apps launched by the agent; keep them alive until disabled or server shutdown.
        if (running.session.mode === "virtual") return;
        yield* cancelIdleShutdown;
        idleShutdownFiber = yield* Effect.sleep(idleShutdownDelay).pipe(
          Effect.andThen(
            lock.withPermits(1)(
              Effect.gen(function* () {
                if (viewers.size === 0 && running?.session.mode !== "virtual") {
                  yield* stopDriverUnlocked({ fromIdleTimer: true });
                } else {
                  idleShutdownFiber = null;
                }
              }),
            ),
          ),
          Effect.forkIn(serviceScope),
        );
      });

      const isDesktopScreenEnabled = serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.desktopScreenEnabled),
        Effect.orElseSucceed(() => false),
      );

      const requireEnabled = Effect.gen(function* () {
        const enabled = yield* isDesktopScreenEnabled;
        if (!enabled) {
          return yield* new DesktopScreenDisabledError({
            message:
              "Remote Screen is turned off on this machine. Enable it in Settings → Labs → Remote Screen.",
          });
        }
      });

      const ensureDriverUnlocked = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* cancelIdleShutdown;
          if (running !== null) return running.session;

          const driverScope = yield* Scope.make();
          return yield* Effect.gen(function* () {
            const session = yield* restore(
              driver.open.pipe(Effect.provideService(Scope.Scope, driverScope)),
            );

            permissions = yield* restore(session.checkPermissions).pipe(
              Effect.orElseSucceed(() => UNKNOWN_PERMISSIONS),
            );
            displays =
              permissions.screenRecording === "denied"
                ? []
                : yield* restore(session.listDisplays).pipe(Effect.orElseSucceed(() => []));
            activeDisplayId =
              displays.find((d) => d.isPrimary)?.id ?? displays[0]?.id ?? ("1" as DesktopDisplayId);

            const pumpFiber = yield* session.frames.pipe(
              Stream.runForEach((frame) =>
                Effect.sync(() => {
                  const viewportChanged =
                    latestFrame === null ||
                    latestFrame.displayId !== frame.displayId ||
                    latestFrame.logicalWidth !== frame.logicalWidth ||
                    latestFrame.logicalHeight !== frame.logicalHeight ||
                    latestFrame.pixelWidth !== frame.pixelWidth ||
                    latestFrame.pixelHeight !== frame.pixelHeight;
                  latestFrame = frame;
                  if (viewportChanged) {
                    broadcastEvent(viewportForFrame(frame));
                  }
                  for (const viewer of viewers.values()) {
                    if (!viewer.paused) {
                      Queue.offerUnsafe(viewer.frames, frame.data);
                    }
                  }
                }),
              ),
              Effect.ignore,
              Effect.forkIn(serviceScope),
            );

            const exitWatchFiber = yield* session.exited.pipe(
              Effect.flatMap((reason) =>
                lock.withPermits(1)(
                  Effect.gen(function* () {
                    if (running?.session !== session) return;
                    const crashed = running;
                    running = null;
                    streaming = false;
                    streamConfig = null;
                    latestFrame = null;
                    activeAgentId = null;
                    yield* Fiber.interrupt(crashed.pumpFiber).pipe(Effect.ignore);
                    yield* Scope.close(crashed.scope, Exit.void).pipe(Effect.ignore);
                    broadcastEvent({
                      _tag: "error",
                      code: "driverExited",
                      message: reason,
                    });
                    broadcastControl();
                  }),
                ),
              ),
              Effect.ignore,
              Effect.forkIn(serviceScope),
            );

            running = { scope: driverScope, session, pumpFiber, exitWatchFiber };
            return session;
          }).pipe(Effect.onError(() => Scope.close(driverScope, Exit.void).pipe(Effect.ignore)));
        }),
      );

      const computeActiveStreamConfig = (): DesktopStreamOptions | null => {
        let maxWidth = 0;
        let maxHeight = 0;
        let quality = 0;
        let maxFps = 0;
        let hasActive = false;
        for (const viewer of viewers.values()) {
          if (viewer.paused) continue;
          hasActive = true;
          maxWidth = Math.max(maxWidth, viewer.maxWidth);
          maxHeight = Math.max(maxHeight, viewer.maxHeight);
          quality = Math.max(quality, viewer.quality);
          maxFps = Math.max(maxFps, viewer.maxFps);
        }
        if (!hasActive) return null;
        return {
          displayId: activeDisplayId ?? ("1" as DesktopDisplayId),
          maxWidth: Math.min(Math.max(maxWidth, 320), MAX_STREAM_WIDTH),
          maxHeight: Math.min(Math.max(maxHeight, 200), MAX_STREAM_HEIGHT),
          quality: Math.min(Math.max(quality, 20), 95),
          maxFps: Math.min(Math.max(maxFps, 1), 30),
        };
      };

      const syncStreamUnlocked = Effect.gen(function* () {
        if (running === null) return;
        const nextConfig = computeActiveStreamConfig();
        if (nextConfig === null) {
          if (streaming) {
            streaming = false;
            latestFrame = null;
            yield* running.session.stopStream.pipe(Effect.ignore);
          }
          return;
        }
        if (permissions.screenRecording === "denied") {
          streaming = false;
          return;
        }
        if (
          !streaming ||
          streamConfig === null ||
          streamConfig.displayId !== nextConfig.displayId ||
          streamConfig.maxWidth !== nextConfig.maxWidth ||
          streamConfig.maxHeight !== nextConfig.maxHeight ||
          streamConfig.quality !== nextConfig.quality ||
          streamConfig.maxFps !== nextConfig.maxFps
        ) {
          streamConfig = nextConfig;
          streaming = true;
          yield* running.session.startStream(nextConfig).pipe(
            Effect.catchTags({
              DesktopScreenDriverError: (error) => {
                streaming = false;
                if (isScreenRecordingPermissionFailure(error.message)) {
                  permissions = { ...permissions, screenRecording: "denied" };
                  broadcastEvent({ _tag: "permissions", permissions });
                  return Effect.void;
                }
                return Effect.fail(error);
              },
            }),
          );
        }
      });

      const recheckPermissionsUnlocked = Effect.gen(function* () {
        // Restart the subprocess because macOS TCC caches grants for the lifetime of a process.
        yield* stopDriverUnlocked();
        const session = yield* ensureDriverUnlocked;
        permissions = yield* session.requestPermissions.pipe(
          Effect.catch(() => session.checkPermissions),
          Effect.orElseSucceed(() => UNKNOWN_PERMISSIONS),
        );
        if (permissions.screenRecording !== "denied") {
          displays = yield* session.listDisplays.pipe(Effect.orElseSucceed(() => []));
          activeDisplayId =
            displays.find((d) => d.isPrimary)?.id ?? displays[0]?.id ?? ("1" as DesktopDisplayId);
        }
        broadcastEvent({ _tag: "permissions", permissions });
        broadcastEvent({ _tag: "displays", displays, activeDisplayId });
        yield* syncStreamUnlocked;
      });

      const assertPermissions = Effect.fn("DesktopScreenService.assertPermissions")(function* (
        needsAccessibility: boolean,
      ) {
        const missing: Array<"screenRecording" | "accessibility"> = [];
        if (permissions.screenRecording === "denied") missing.push("screenRecording");
        if (needsAccessibility && permissions.accessibility === "denied") {
          missing.push("accessibility");
        }
        if (missing.length > 0) {
          return yield* new DesktopScreenPermissionError({
            missing,
            message: `Desktop permissions required on this machine: ${missing.join(", ")}. Grant them in System Settings → Privacy & Security.`,
          });
        }
      });

      // React to disabling the setting live: disconnect viewers and stop the driver immediately.
      yield* serverSettings.streamChanges.pipe(
        Stream.runForEach((settings) =>
          settings.desktopScreenEnabled
            ? Effect.void
            : lock.withPermits(1)(
                Effect.gen(function* () {
                  for (const viewer of viewers.values()) {
                    Queue.offerUnsafe(viewer.events, { _tag: "disabled" });
                  }
                  yield* stopDriverUnlocked();
                }),
              ),
        ),
        Effect.ignore,
        Effect.forkIn(serviceScope),
      );

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          control.close();
          yield* stopDriverUnlocked();
        }),
      );

      const attachViewer = Effect.fn("DesktopScreenService.attachViewer")(function* (
        attachOptions: AttachDesktopViewerOptions,
      ) {
        yield* requireEnabled;
        const viewerId = `viewer-${nextViewerSeq++}`;
        const events = yield* Queue.bounded<DesktopScreenViewerEvent>(64);
        const frames = yield* Queue.sliding<Uint8Array>(1);
        const viewer: ActiveViewer = {
          id: viewerId,
          canOperate: attachOptions.canOperate,
          events,
          frames,
          maxWidth: attachOptions.maxWidth ?? DEFAULT_MAX_WIDTH,
          maxHeight: attachOptions.maxHeight ?? DEFAULT_MAX_HEIGHT,
          quality: attachOptions.quality ?? DEFAULT_QUALITY,
          maxFps: attachOptions.maxFps ?? DEFAULT_MAX_FPS,
          paused: attachOptions.paused === true,
        };

        yield* lock.withPermits(1)(
          Effect.gen(function* () {
            // If previous driver had denied permissions, restart it so newly granted TCC permissions take effect.
            if (
              running !== null &&
              (permissions.screenRecording === "denied" || permissions.accessibility === "denied")
            ) {
              yield* stopDriverUnlocked();
            }
            yield* ensureDriverUnlocked;
            if (
              attachOptions.canOperate &&
              attachOptions.displayId !== undefined &&
              displays.some((d) => d.id === attachOptions.displayId)
            ) {
              activeDisplayId = attachOptions.displayId;
            }
          }),
        );

        // Register the viewer in an infallible acquire so the finalizer always cleans it up even if startStream fails below.
        yield* Effect.acquireRelease(
          lock.withPermits(1)(
            Effect.sync(() => {
              viewers.set(viewerId, viewer);
              Queue.offerUnsafe(events, { _tag: "permissions", permissions });
              Queue.offerUnsafe(events, { _tag: "displays", displays, activeDisplayId });
              Queue.offerUnsafe(events, controlEventForViewer(viewer));
              if (latestFrame !== null) {
                Queue.offerUnsafe(events, viewportForFrame(latestFrame));
                if (!viewer.paused) {
                  Queue.offerUnsafe(frames, latestFrame.data);
                }
              }
            }),
          ),
          () =>
            lock.withPermits(1)(
              Effect.gen(function* () {
                viewers.delete(viewerId);
                if (control.controller === viewerId) {
                  if (running !== null) {
                    yield* running.session.releaseAll.pipe(Effect.ignore);
                  }
                  yield* Effect.promise(() => control.release(viewerId)).pipe(Effect.ignore);
                }
                yield* Queue.shutdown(events).pipe(Effect.ignore);
                yield* Queue.shutdown(frames).pipe(Effect.ignore);
                yield* syncStreamUnlocked.pipe(Effect.ignore);
                yield* scheduleIdleShutdownUnlocked;
              }),
            ),
        );

        yield* lock.withPermits(1)(syncStreamUnlocked);

        const handleInput = Effect.fn("DesktopScreenService.viewerInput")(function* (
          input: DesktopScreenInput,
        ) {
          yield* requireEnabled;
          if (input.type === "recheckPermissions") {
            if (!viewer.canOperate) return;
            return yield* lock.withPermits(1)(recheckPermissionsUnlocked);
          }
          if (input.type === "takeControl") {
            if (!viewer.canOperate) return;
            return yield* Effect.tryPromise({
              try: () => control.take(viewerId),
              catch: mapControlError,
            }).pipe(Effect.asVoid);
          }
          if (input.type === "handBack") {
            if (control.controller === viewerId) {
              if (running !== null) {
                yield* running.session.releaseAll.pipe(Effect.ignore);
              }
              return yield* Effect.tryPromise({
                try: () => control.release(viewerId),
                catch: mapControlError,
              }).pipe(Effect.asVoid);
            }
            return;
          }
          if (input.type === "selectDisplay") {
            if (!viewer.canOperate) return;
            return yield* lock.withPermits(1)(
              Effect.gen(function* () {
                if (!displays.some((d) => d.id === input.displayId)) return;
                activeDisplayId = input.displayId;
                broadcastEvent({ _tag: "displays", displays, activeDisplayId });
                yield* syncStreamUnlocked;
              }),
            );
          }
          if (!viewer.canOperate) return;
          if (control.controller !== viewerId) {
            return;
          }

          if (input.type === "releaseAll") {
            if (running !== null) {
              yield* running.session.releaseAll.pipe(Effect.ignore);
            }
            return;
          }

          const session = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const wasStopped = running === null;
              const active = yield* ensureDriverUnlocked;
              if (wasStopped && viewers.size > 0) {
                yield* syncStreamUnlocked.pipe(Effect.ignore);
              }
              return active;
            }),
          );
          yield* assertPermissions(true);

          switch (input.type) {
            case "mouse":
              return yield* session.mouse({
                action: input.action,
                x: input.x,
                y: input.y,
                button: input.button,
                modifiers: input.modifiers,
                displayId: input.displayId ?? activeDisplayId ?? undefined,
              });
            case "drag":
              return yield* session.drag({
                fromX: input.fromX,
                fromY: input.fromY,
                toX: input.toX,
                toY: input.toY,
                button: input.button,
                displayId: input.displayId ?? activeDisplayId ?? undefined,
              });
            case "scroll":
              return yield* session.scroll({
                x: input.x,
                y: input.y,
                deltaX: input.deltaX,
                deltaY: input.deltaY,
                displayId: input.displayId ?? activeDisplayId ?? undefined,
              });
            case "key":
              return yield* session.key({
                action: input.action,
                key: input.key,
                modifiers: input.modifiers,
              });
            case "type":
              return yield* session.type({ text: input.text });
          }
        });

        const setPaused = Effect.fn("DesktopScreenService.setPaused")(function* (paused: boolean) {
          yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (viewer.paused === paused) return;
              viewer.paused = paused;
              yield* syncStreamUnlocked.pipe(Effect.ignore);
            }),
          );
        });

        return {
          viewerId,
          events,
          frames,
          input: handleInput,
          setPaused,
        } satisfies DesktopScreenViewerHandle;
      });

      const runAgentOperation = <A>(
        agentId: string,
        needsAccessibility: boolean,
        fn: (session: DesktopDriverSession) => Effect.Effect<A, DesktopScreenError>,
      ): Effect.Effect<A, DesktopScreenError> =>
        agentLock.withPermits(1)(
          Effect.gen(function* () {
            yield* requireEnabled;
            const session = yield* lock.withPermits(1)(
              Effect.gen(function* () {
                const wasStopped = running === null;
                const active = yield* ensureDriverUnlocked;
                if (wasStopped && viewers.size > 0) {
                  yield* syncStreamUnlocked.pipe(Effect.ignore);
                }
                return active;
              }),
            );
            yield* assertPermissions(needsAccessibility);
            yield* cancelAgentBadgeClear;
            const previousAgent = activeAgentId;
            activeAgentId = agentId;
            if (previousAgent !== agentId && control.controller === null) {
              broadcastControl();
            }
            return yield* Effect.tryPromise({
              try: () => control.agent(agentId, () => runPromise(fn(session))),
              catch: mapControlError,
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  yield* scheduleAgentBadgeClear;
                  yield* lock.withPermits(1)(scheduleIdleShutdownUnlocked);
                }),
              ),
            );
          }),
        );

      const resolveAgentPoint = (
        agentId: string,
        x: number,
        y: number,
        requestedDisplayId?: DesktopDisplayId,
      ): Effect.Effect<
        { readonly x: number; readonly y: number; readonly displayId: DesktopDisplayId },
        DesktopScreenDriverError
      > => {
        const last = lastAgentFrameByAgent.get(agentId);
        const targetDisplayId =
          requestedDisplayId ?? last?.displayId ?? activeDisplayId ?? ("1" as DesktopDisplayId);
        if (
          last &&
          last.displayId === targetDisplayId &&
          last.pixelWidth > 0 &&
          last.pixelHeight > 0
        ) {
          const scaledX = Math.round((x / last.pixelWidth) * last.logicalWidth);
          const scaledY = Math.round((y / last.pixelHeight) * last.logicalHeight);
          return Effect.succeed({
            displayId: targetDisplayId,
            x: Math.max(0, Math.min(last.logicalWidth - 1, scaledX)),
            y: Math.max(0, Math.min(last.logicalHeight - 1, scaledY)),
          });
        }
        return Effect.fail(
          new DesktopScreenDriverError({
            operation: "resolveCoordinates",
            message:
              "No screenshot frame is cached for this display. Call computer_screenshot first so image pixel coordinates can be mapped accurately.",
          }),
        );
      };

      const emitAgentCursor = (
        action: "move" | "click" | "doubleClick" | "tripleClick" | "scroll" | "drag",
        x: number,
        y: number,
        displayId: DesktopDisplayId,
      ) =>
        Clock.currentTimeMillis.pipe(
          Effect.tap((timestampMs) =>
            Effect.sync(() =>
              broadcastEvent({
                _tag: "agentCursor",
                action,
                x,
                y,
                displayId,
                timestampMs,
              }),
            ),
          ),
          Effect.asVoid,
        );

      const agentScreenInfo = Effect.fn("DesktopScreenService.agentScreenInfo")(function* (
        _agentId: string,
        options?: { readonly refresh?: boolean | undefined },
      ) {
        yield* requireEnabled;
        const session = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const active = yield* ensureDriverUnlocked;
            if (options?.refresh === true) {
              permissions = yield* active.checkPermissions.pipe(
                Effect.orElseSucceed(() => permissions),
              );
            }
            if (
              permissions.screenRecording !== "denied" &&
              (options?.refresh === true || displays.length === 0)
            ) {
              displays = yield* active.listDisplays.pipe(Effect.orElseSucceed(() => displays));
              activeDisplayId =
                displays.find((d) => d.id === activeDisplayId)?.id ??
                displays.find((d) => d.isPrimary)?.id ??
                displays[0]?.id ??
                activeDisplayId;
            }
            yield* scheduleIdleShutdownUnlocked;
            return active;
          }),
        );
        const info = controllerInfo();
        const primary = displays.find((d) => d.isPrimary) ?? displays[0];
        return {
          platform: driver.platform,
          mode: session.mode,
          permissions,
          displays,
          activeDisplayId,
          controller: info.mode,
          virtualDisplay: primary?.virtualDisplay ?? null,
        };
      });

      // Sleeps outside SessionControl so a human takeover resolves immediately without waiting for delayMs.
      const sleepWithTakeoverGuard = (agentId: string, delayMs: number) =>
        delayMs <= 0
          ? Effect.void
          : Effect.scoped(
              Effect.gen(function* () {
                if (!control.isOpen || !control.agentCanActNow(agentId)) {
                  return yield* mapControlError(
                    new BrowserControlInterrupted({
                      reason: !control.isOpen ? "closed" : "humanControl",
                    }),
                  );
                }
                const interrupted = yield* Deferred.make<void>();
                const onTakeover = () => {
                  if (!control.isOpen || control.controller !== null) {
                    Deferred.doneUnsafe(interrupted, Exit.void);
                  }
                };
                yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    takeoverListeners.add(onTakeover);
                  }),
                  () =>
                    Effect.sync(() => {
                      takeoverListeners.delete(onTakeover);
                    }),
                );
                yield* Effect.raceFirst(
                  Effect.sleep(Duration.millis(delayMs)),
                  Deferred.await(interrupted),
                );
                if (!control.isOpen || !control.agentCanActNow(agentId)) {
                  return yield* mapControlError(
                    new BrowserControlInterrupted({
                      reason: !control.isOpen ? "closed" : "humanControl",
                    }),
                  );
                }
              }),
            );

      const agentScreenshot = Effect.fn("DesktopScreenService.agentScreenshot")(function* (
        agentId: string,
        screenshotOptions?: {
          readonly displayId?: DesktopDisplayId | undefined;
          readonly delayMs?: number | undefined;
        },
      ) {
        yield* requireEnabled;
        const waitMs = clampDelayMs(screenshotOptions?.delayMs, 0);
        if (waitMs > 0) {
          yield* sleepWithTakeoverGuard(agentId, waitMs);
        }
        return yield* runAgentOperation(agentId, false, (session) =>
          Effect.gen(function* () {
            const targetDisplayId =
              screenshotOptions?.displayId ?? activeDisplayId ?? ("1" as DesktopDisplayId);
            // Always capture at deterministic agent dimensions so image coordinates stay stable across viewer resizes.
            const frame = yield* session.captureFrame({
              displayId: targetDisplayId,
              maxWidth: AGENT_SCREENSHOT_MAX_WIDTH,
              maxHeight: AGENT_SCREENSHOT_MAX_HEIGHT,
              quality: AGENT_SCREENSHOT_QUALITY,
            });
            lastAgentFrameByAgent.set(agentId, {
              displayId: frame.displayId,
              pixelWidth: frame.pixelWidth,
              pixelHeight: frame.pixelHeight,
              logicalWidth: frame.logicalWidth,
              logicalHeight: frame.logicalHeight,
            });
            return {
              data: frame.data,
              mimeType: "image/jpeg" as const,
              displayId: frame.displayId,
              pixelWidth: frame.pixelWidth,
              pixelHeight: frame.pixelHeight,
              logicalWidth: frame.logicalWidth,
              logicalHeight: frame.logicalHeight,
            };
          }),
        );
      });

      const maybeCaptureAfterAction = (
        agentId: string,
        options: {
          readonly screenshot?: boolean | undefined;
          readonly delayMs?: number | undefined;
          readonly displayId?: DesktopDisplayId | undefined;
        },
      ): Effect.Effect<AgentActionResult> => {
        // The input action has already been delivered; post-action wait/capture failures must not
        // masquerade as a failed action and trick the agent into repeating a side-effecting click.
        if (options.screenshot !== true) {
          const waitMs = clampDelayMs(options.delayMs, 0);
          if (waitMs <= 0) return Effect.succeed<AgentActionResult>({});
          return sleepWithTakeoverGuard(agentId, waitMs).pipe(
            Effect.as<AgentActionResult>({}),
            Effect.catch((error) =>
              Effect.succeed<AgentActionResult>({
                note: `Action completed, but the post-action wait stopped early: ${error.message} Do not repeat the action.`,
              }),
            ),
          );
        }
        const waitMs = clampDelayMs(options.delayMs, DEFAULT_ACTION_SCREENSHOT_DELAY_MS);
        const targetDisplayId =
          options.displayId ??
          lastAgentFrameByAgent.get(agentId)?.displayId ??
          activeDisplayId ??
          undefined;
        return agentScreenshot(agentId, {
          displayId: targetDisplayId,
          delayMs: waitMs,
        }).pipe(
          Effect.map((screenshot): AgentActionResult => ({ screenshot })),
          Effect.catch((error) =>
            Effect.succeed<AgentActionResult>({
              note: `Action completed, but the follow-up screenshot failed: ${error.message} Do not repeat the action.`,
            }),
          ),
        );
      };

      const agentMouse = Effect.fn("DesktopScreenService.agentMouse")(function* (
        agentId: string,
        input: {
          readonly action: "move" | "click" | "doubleClick" | "tripleClick";
          readonly x: number;
          readonly y: number;
          readonly button?: DesktopMouseButton | undefined;
          readonly modifiers?: ReadonlyArray<DesktopKeyModifier> | undefined;
          readonly displayId?: DesktopDisplayId | undefined;
          readonly screenshot?: boolean | undefined;
          readonly delayMs?: number | undefined;
        },
      ) {
        const displayId = yield* runAgentOperation(agentId, true, (session) =>
          Effect.gen(function* () {
            const point = yield* resolveAgentPoint(agentId, input.x, input.y, input.displayId);
            yield* emitAgentCursor(input.action, point.x, point.y, point.displayId);
            yield* session.mouse({
              action: input.action,
              x: point.x,
              y: point.y,
              button: input.button,
              modifiers: input.modifiers,
              displayId: point.displayId,
            });
            return point.displayId;
          }),
        );
        return yield* maybeCaptureAfterAction(agentId, {
          screenshot: input.screenshot,
          delayMs: input.delayMs,
          displayId,
        });
      });

      const agentDrag = Effect.fn("DesktopScreenService.agentDrag")(function* (
        agentId: string,
        input: {
          readonly fromX: number;
          readonly fromY: number;
          readonly toX: number;
          readonly toY: number;
          readonly button?: DesktopMouseButton | undefined;
          readonly displayId?: DesktopDisplayId | undefined;
          readonly screenshot?: boolean | undefined;
          readonly delayMs?: number | undefined;
        },
      ) {
        const displayId = yield* runAgentOperation(agentId, true, (session) =>
          Effect.gen(function* () {
            const from = yield* resolveAgentPoint(
              agentId,
              input.fromX,
              input.fromY,
              input.displayId,
            );
            const to = yield* resolveAgentPoint(agentId, input.toX, input.toY, from.displayId);
            yield* emitAgentCursor("drag", to.x, to.y, from.displayId);
            yield* session.drag({
              fromX: from.x,
              fromY: from.y,
              toX: to.x,
              toY: to.y,
              button: input.button,
              displayId: from.displayId,
            });
            return from.displayId;
          }),
        );
        return yield* maybeCaptureAfterAction(agentId, {
          screenshot: input.screenshot,
          delayMs: input.delayMs,
          displayId,
        });
      });

      const agentScroll = Effect.fn("DesktopScreenService.agentScroll")(function* (
        agentId: string,
        input: {
          readonly x: number;
          readonly y: number;
          readonly deltaX: number;
          readonly deltaY: number;
          readonly displayId?: DesktopDisplayId | undefined;
          readonly screenshot?: boolean | undefined;
          readonly delayMs?: number | undefined;
        },
      ) {
        const displayId = yield* runAgentOperation(agentId, true, (session) =>
          Effect.gen(function* () {
            const point = yield* resolveAgentPoint(agentId, input.x, input.y, input.displayId);
            yield* emitAgentCursor("scroll", point.x, point.y, point.displayId);
            yield* session.scroll({
              x: point.x,
              y: point.y,
              deltaX: input.deltaX,
              deltaY: input.deltaY,
              displayId: point.displayId,
            });
            return point.displayId;
          }),
        );
        return yield* maybeCaptureAfterAction(agentId, {
          screenshot: input.screenshot,
          delayMs: input.delayMs,
          displayId,
        });
      });

      const agentKey = Effect.fn("DesktopScreenService.agentKey")(function* (
        agentId: string,
        input: {
          readonly key: string;
          readonly modifiers?: ReadonlyArray<DesktopKeyModifier> | undefined;
          readonly screenshot?: boolean | undefined;
          readonly delayMs?: number | undefined;
        },
      ) {
        yield* runAgentOperation(agentId, true, (session) =>
          session.key({
            action: "press",
            key: input.key,
            modifiers: input.modifiers,
          }),
        );
        return yield* maybeCaptureAfterAction(agentId, {
          screenshot: input.screenshot,
          delayMs: input.delayMs,
        });
      });

      const agentType = Effect.fn("DesktopScreenService.agentType")(function* (
        agentId: string,
        input: {
          readonly text: string;
          readonly screenshot?: boolean | undefined;
          readonly delayMs?: number | undefined;
        },
      ) {
        yield* runAgentOperation(agentId, true, (session) => session.type({ text: input.text }));
        return yield* maybeCaptureAfterAction(agentId, {
          screenshot: input.screenshot,
          delayMs: input.delayMs,
        });
      });

      return DesktopScreenService.of({
        attachViewer,
        agentScreenInfo,
        agentScreenshot,
        agentMouse,
        agentDrag,
        agentScroll,
        agentKey,
        agentType,
      });
    }),
  );

export const layer = makeLayer();

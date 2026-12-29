// oxlint-disable effecttsgo/node-builtin-import -- Subprocess driver framing uses Node streams directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type DesktopDisplay,
  type DesktopDisplayId,
  type DesktopKeyModifier,
  type DesktopMouseButton,
  type DesktopPermissionStatus,
  DesktopScreenDriverError,
  type DesktopScreenMode,
  DesktopScreenUnavailableError,
} from "@t3tools/contracts/desktopScreen";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const DRIVER_PACKET_JSON = 0x01;
const DRIVER_PACKET_FRAME = 0x02;
const DRIVER_PACKET_CAPTURE = 0x03;
const MAX_DRIVER_PACKET_BYTES = 16 * 1024 * 1024;
const FRAME_HEADER_BYTES = 16;
const CAPTURE_HEADER_BYTES = 20;

export interface DesktopFrame {
  readonly data: Uint8Array;
  readonly displayId: DesktopDisplayId;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly capturedAtMs: number;
}

export interface DesktopStreamOptions {
  readonly displayId: DesktopDisplayId;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
  readonly maxFps: number;
}

export interface DesktopMouseCommand {
  readonly action: "move" | "down" | "up" | "click" | "doubleClick" | "tripleClick";
  readonly x: number;
  readonly y: number;
  readonly button?: DesktopMouseButton | undefined;
  readonly modifiers?: ReadonlyArray<DesktopKeyModifier> | undefined;
  readonly displayId?: DesktopDisplayId | undefined;
}

export interface DesktopDragCommand {
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly button?: DesktopMouseButton | undefined;
  readonly displayId?: DesktopDisplayId | undefined;
}

export interface DesktopScrollCommand {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly displayId?: DesktopDisplayId | undefined;
}

export interface DesktopKeyCommand {
  readonly action: "down" | "up" | "press";
  readonly key: string;
  readonly modifiers?: ReadonlyArray<DesktopKeyModifier> | undefined;
}

export interface DesktopTypeCommand {
  readonly text: string;
}

export interface DesktopDriverSession {
  readonly mode: DesktopScreenMode;
  readonly listDisplays: Effect.Effect<ReadonlyArray<DesktopDisplay>, DesktopScreenDriverError>;
  readonly checkPermissions: Effect.Effect<DesktopPermissionStatus, DesktopScreenDriverError>;
  readonly requestPermissions: Effect.Effect<DesktopPermissionStatus, DesktopScreenDriverError>;
  readonly startStream: (
    options: DesktopStreamOptions,
  ) => Effect.Effect<void, DesktopScreenDriverError>;
  readonly stopStream: Effect.Effect<void, DesktopScreenDriverError>;
  readonly captureFrame: (
    options: Omit<DesktopStreamOptions, "maxFps">,
  ) => Effect.Effect<DesktopFrame, DesktopScreenDriverError>;
  readonly mouse: (command: DesktopMouseCommand) => Effect.Effect<void, DesktopScreenDriverError>;
  readonly drag: (command: DesktopDragCommand) => Effect.Effect<void, DesktopScreenDriverError>;
  readonly scroll: (command: DesktopScrollCommand) => Effect.Effect<void, DesktopScreenDriverError>;
  readonly key: (command: DesktopKeyCommand) => Effect.Effect<void, DesktopScreenDriverError>;
  readonly type: (command: DesktopTypeCommand) => Effect.Effect<void, DesktopScreenDriverError>;
  readonly releaseAll: Effect.Effect<void, DesktopScreenDriverError>;
  readonly frames: Stream.Stream<DesktopFrame>;
  /** Completes when the underlying driver process exits or reports a fatal stream stop. */
  readonly exited: Effect.Effect<string>;
}

export class DesktopDriver extends Context.Service<
  DesktopDriver,
  {
    readonly platform: string;
    readonly open: Effect.Effect<
      DesktopDriverSession,
      DesktopScreenUnavailableError | DesktopScreenDriverError,
      Scope.Scope
    >;
  }
>()("t3/desktopScreen/DesktopDriver") {}

export type DecodedDriverPacket =
  | { readonly type: typeof DRIVER_PACKET_JSON; readonly json: Record<string, unknown> }
  | {
      readonly type: typeof DRIVER_PACKET_FRAME;
      readonly pixelWidth: number;
      readonly pixelHeight: number;
      readonly logicalWidth: number;
      readonly logicalHeight: number;
      readonly jpeg: Uint8Array;
    }
  | {
      readonly type: typeof DRIVER_PACKET_CAPTURE;
      readonly id: number;
      readonly pixelWidth: number;
      readonly pixelHeight: number;
      readonly logicalWidth: number;
      readonly logicalHeight: number;
      readonly jpeg: Uint8Array;
    };

/**
 * Stateful incremental decoder for the framed stdout binary protocol:
 * `[1 byte type][4 bytes big-endian payload length][payload]`
 */
export class DriverPacketDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): DecodedDriverPacket[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const packets: DecodedDriverPacket[] = [];

    while (this.buffer.length >= 5) {
      const type = this.buffer.readUInt8(0);
      const length = this.buffer.readUInt32BE(1);
      if (length > MAX_DRIVER_PACKET_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Desktop driver packet exceeds ${MAX_DRIVER_PACKET_BYTES} bytes.`);
      }
      if (this.buffer.length < 5 + length) {
        break;
      }
      const payload = this.buffer.subarray(5, 5 + length);
      this.buffer = this.buffer.subarray(5 + length);

      if (type === DRIVER_PACKET_JSON) {
        const parsed = JSON.parse(payload.toString("utf8")) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          packets.push({ type: DRIVER_PACKET_JSON, json: parsed as Record<string, unknown> });
        }
      } else if (type === DRIVER_PACKET_FRAME && payload.length > FRAME_HEADER_BYTES) {
        packets.push({
          type: DRIVER_PACKET_FRAME,
          pixelWidth: payload.readUInt32BE(0),
          pixelHeight: payload.readUInt32BE(4),
          logicalWidth: payload.readUInt32BE(8),
          logicalHeight: payload.readUInt32BE(12),
          jpeg: Uint8Array.from(payload.subarray(FRAME_HEADER_BYTES)),
        });
      } else if (type === DRIVER_PACKET_CAPTURE && payload.length > CAPTURE_HEADER_BYTES) {
        packets.push({
          type: DRIVER_PACKET_CAPTURE,
          id: payload.readUInt32BE(0),
          pixelWidth: payload.readUInt32BE(4),
          pixelHeight: payload.readUInt32BE(8),
          logicalWidth: payload.readUInt32BE(12),
          logicalHeight: payload.readUInt32BE(16),
          jpeg: Uint8Array.from(payload.subarray(CAPTURE_HEADER_BYTES)),
        });
      }
    }

    return packets;
  }
}

function resolveDesktopDriverBinaryPath(platform: string, arch: string): string | null {
  const explicit = process.env.T3CODE_DESKTOP_DRIVER_PATH?.trim();
  if (explicit && NodeFS.existsSync(explicit)) return explicit;

  const platformKey = `${platform}-${arch}`;
  const binaryName = "t3-desktop-driver";
  const moduleDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const execDir = NodePath.dirname(process.execPath);
  const electronResourcesPath = (process as { readonly resourcesPath?: string }).resourcesPath;

  const candidates = [
    ...(electronResourcesPath
      ? [NodePath.join(electronResourcesPath, "desktop-driver", binaryName)]
      : []),
    // Standalone CLI archive and desktop app Resources fallbacks (macOS & Linux Electron)
    NodePath.join(execDir, "desktop-driver", platformKey, binaryName),
    NodePath.join(execDir, "resources", "desktop-driver", binaryName),
    NodePath.join(execDir, "..", "Resources", "desktop-driver", binaryName),
    NodePath.join(moduleDir, "..", "..", "dist", "desktop-driver", platformKey, binaryName),
    // Local dev builds inside the monorepo
    ...(platform === "darwin"
      ? [
          NodePath.resolve(
            moduleDir,
            "../../../../native/desktop-driver-macos/.build/release",
            binaryName,
          ),
        ]
      : platform === "linux"
        ? [
            NodePath.resolve(
              moduleDir,
              "../../../../native/desktop-driver-linux/.build/release",
              binaryName,
            ),
          ]
        : []),
  ];

  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return null;
}

const defaultModeForPlatform = (platform: string): DesktopScreenMode => {
  if (platform !== "linux") return "physical";
  if (process.env.T3_DESKTOP_DISPLAY?.trim()) return "physical";
  // Wayland + XWayland root capture only sees X11 windows; prefer virtual Xvfb unless overridden.
  if (!process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return "virtual";
  return "physical";
};

const parsePermissions = (res: Record<string, unknown>): DesktopPermissionStatus => ({
  screenRecording:
    res.screenRecording === "granted" || res.screenRecording === "denied"
      ? res.screenRecording
      : ("unknown" as const),
  accessibility:
    res.accessibility === "granted" || res.accessibility === "denied"
      ? res.accessibility
      : ("unknown" as const),
});

export const layerSubprocess: Layer.Layer<DesktopDriver> = Layer.effect(
  DesktopDriver,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;

    return DesktopDriver.of({
      platform,
      open: Effect.acquireRelease(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const binary = resolveDesktopDriverBinaryPath(platform, arch);
          if (binary === null) {
            return yield* new DesktopScreenUnavailableError({
              message: "Native t3-desktop-driver binary is not available on this host.",
            });
          }
          const mode = defaultModeForPlatform(platform);
          const child = NodeChildProcess.spawn(binary, ["--mode", mode], {
            stdio: ["pipe", "pipe", "pipe"],
            env: process.env,
          });

          const frameQueue = yield* Queue.sliding<DesktopFrame>(2);
          const exitedDeferred = yield* Deferred.make<string>();
          const processExitedDeferred = yield* Deferred.make<void>();
          const decoder = new DriverPacketDecoder();
          const pending = new Map<
            number,
            Deferred.Deferred<Record<string, unknown>, DesktopScreenDriverError>
          >();
          let nextId = 1;
          let currentDisplayId = "1" as DesktopDisplayId;
          let exited = false;
          let exitReason: string | null = null;
          let stderrTail = "";

          const failAllPending = (reason: string) => {
            for (const [, deferred] of pending) {
              Deferred.doneUnsafe(
                deferred,
                Exit.fail(
                  new DesktopScreenDriverError({
                    operation: "driver",
                    message: reason,
                  }),
                ),
              );
            }
            pending.clear();
          };

          const markExited = (reason: string) => {
            exited = true;
            exitReason = exitReason ?? reason;
            failAllPending(reason);
            Deferred.doneUnsafe(exitedDeferred, Exit.succeed(reason));
          };

          // Prevent EPIPE on a dead driver from crashing the Node process as an unhandled stream error.
          child.stdin.on("error", () => {});

          child.stdout.on("data", (chunk: Buffer) => {
            try {
              for (const packet of decoder.push(chunk)) {
                if (packet.type === DRIVER_PACKET_JSON) {
                  if (packet.json.event === "streamStopped") {
                    const reason =
                      typeof packet.json.reason === "string"
                        ? packet.json.reason
                        : "Desktop capture stream stopped unexpectedly.";
                    Deferred.doneUnsafe(exitedDeferred, Exit.succeed(reason));
                    continue;
                  }
                  const id = packet.json.id;
                  if (typeof id === "number") {
                    const deferred = pending.get(id);
                    if (deferred) {
                      pending.delete(id);
                      if (packet.json.ok === false) {
                        Deferred.doneUnsafe(
                          deferred,
                          Exit.fail(
                            new DesktopScreenDriverError({
                              operation: String(packet.json.op ?? "driver"),
                              message:
                                typeof packet.json.error === "string"
                                  ? packet.json.error
                                  : "Desktop driver returned an error.",
                            }),
                          ),
                        );
                      } else {
                        Deferred.doneUnsafe(deferred, Exit.succeed(packet.json));
                      }
                    }
                  }
                } else if (packet.type === DRIVER_PACKET_CAPTURE) {
                  const deferred = pending.get(packet.id);
                  if (deferred) {
                    pending.delete(packet.id);
                    Deferred.doneUnsafe(
                      deferred,
                      Exit.succeed({
                        id: packet.id,
                        ok: true,
                        pixelWidth: packet.pixelWidth,
                        pixelHeight: packet.pixelHeight,
                        logicalWidth: packet.logicalWidth,
                        logicalHeight: packet.logicalHeight,
                        jpegBytes: packet.jpeg,
                      }),
                    );
                  }
                } else {
                  Queue.offerUnsafe(frameQueue, {
                    data: packet.jpeg,
                    displayId: currentDisplayId,
                    pixelWidth: packet.pixelWidth,
                    pixelHeight: packet.pixelHeight,
                    logicalWidth: packet.logicalWidth,
                    logicalHeight: packet.logicalHeight,
                    capturedAtMs: clock.currentTimeMillisUnsafe(),
                  });
                }
              }
            } catch (cause) {
              markExited(
                cause instanceof Error ? cause.message : "Failed to decode desktop driver packet.",
              );
            }
          });

          child.stderr.on("data", (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
          });

          child.on("close", (code, signal) => {
            Deferred.doneUnsafe(processExitedDeferred, Exit.void);
            markExited(
              `Desktop driver exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
            );
          });

          child.on("error", (error) => {
            Deferred.doneUnsafe(processExitedDeferred, Exit.void);
            markExited(`Desktop driver failed to spawn: ${error.message}`);
          });

          const request = Effect.fn("DesktopDriver.request")(function* (
            op: string,
            payload: Record<string, unknown> = {},
          ) {
            if (exited || !child.stdin.writable || child.stdin.destroyed) {
              return yield* new DesktopScreenDriverError({
                operation: op,
                message:
                  exitReason ??
                  (stderrTail.trim()
                    ? `Desktop driver exited: ${stderrTail.trim()}`
                    : "Desktop driver process is not running."),
              });
            }
            const id = nextId++;
            const deferred = yield* Deferred.make<
              Record<string, unknown>,
              DesktopScreenDriverError
            >();
            pending.set(id, deferred);
            const line = `${encodeJsonUnknown({ id, op, ...payload })}\n`;
            child.stdin.write(line);
            return yield* Deferred.await(deferred).pipe(
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () => {
                  pending.delete(id);
                  return Effect.fail(
                    new DesktopScreenDriverError({
                      operation: op,
                      message: `Desktop driver timed out waiting for '${op}'.`,
                    }),
                  );
                },
              }),
            );
          });

          const session: DesktopDriverSession = {
            mode,
            listDisplays: request("listDisplays").pipe(
              Effect.map((res) =>
                Array.isArray(res.displays) ? (res.displays as DesktopDisplay[]) : [],
              ),
            ),
            checkPermissions: request("checkPermissions").pipe(Effect.map(parsePermissions)),
            requestPermissions: request("requestPermissions").pipe(Effect.map(parsePermissions)),
            startStream: (options) =>
              Effect.sync(() => {
                currentDisplayId = options.displayId;
              }).pipe(
                Effect.andThen(
                  request("startStream", {
                    displayId: options.displayId,
                    maxWidth: options.maxWidth,
                    maxHeight: options.maxHeight,
                    quality: options.quality,
                    maxFps: options.maxFps,
                  }),
                ),
                Effect.asVoid,
              ),
            stopStream: request("stopStream").pipe(Effect.asVoid),
            captureFrame: (options) =>
              request("captureFrame", {
                displayId: options.displayId,
                maxWidth: options.maxWidth,
                maxHeight: options.maxHeight,
                quality: options.quality,
              }).pipe(
                Effect.flatMap((res) => {
                  const data =
                    res.jpegBytes instanceof Uint8Array
                      ? res.jpegBytes
                      : typeof res.jpegBase64 === "string"
                        ? Uint8Array.from(Buffer.from(res.jpegBase64, "base64"))
                        : null;
                  if (data === null) {
                    return Effect.fail(
                      new DesktopScreenDriverError({
                        operation: "captureFrame",
                        message: "Desktop driver returned no JPEG payload.",
                      }),
                    );
                  }
                  return Effect.succeed<DesktopFrame>({
                    data,
                    displayId: options.displayId,
                    pixelWidth: Number(res.pixelWidth ?? options.maxWidth),
                    pixelHeight: Number(res.pixelHeight ?? options.maxHeight),
                    logicalWidth: Number(res.logicalWidth ?? options.maxWidth),
                    logicalHeight: Number(res.logicalHeight ?? options.maxHeight),
                    capturedAtMs: clock.currentTimeMillisUnsafe(),
                  });
                }),
              ),
            mouse: (command) => request("mouse", { ...command }).pipe(Effect.asVoid),
            drag: (command) => request("drag", { ...command }).pipe(Effect.asVoid),
            scroll: (command) => request("scroll", { ...command }).pipe(Effect.asVoid),
            key: (command) => request("key", { ...command }).pipe(Effect.asVoid),
            type: (command) => request("type", { ...command }).pipe(Effect.asVoid),
            releaseAll: request("releaseAll").pipe(Effect.asVoid),
            frames: Stream.fromQueue(frameQueue),
            exited: Deferred.await(exitedDeferred),
          };

          return { session, child, frameQueue, processExitedDeferred };
        }),
        ({ child, frameQueue, processExitedDeferred }) =>
          Effect.gen(function* () {
            yield* Queue.shutdown(frameQueue).pipe(Effect.ignore);
            yield* Effect.sync(() => {
              try {
                child.stdin.end();
              } catch {
                // ignore broken pipe on teardown
              }
              if (!child.killed && child.exitCode === null) {
                child.kill("SIGTERM");
              }
            });
            if (child.exitCode === null) {
              yield* Deferred.await(processExitedDeferred).pipe(
                Effect.timeoutOption("2 seconds"),
                Effect.ignore,
              );
              yield* Effect.sync(() => {
                if (child.exitCode === null) {
                  try {
                    child.kill("SIGKILL");
                  } catch {
                    // already exited
                  }
                }
              });
            }
          }),
      ).pipe(Effect.map(({ session }) => session)),
    });
  }),
);

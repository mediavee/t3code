// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  code: Schema.Literals([
    "disabled",
    "unsupported_platform",
    "screen_locked",
    "permission_denied",
    "execution_failed",
    "invalid_input",
  ]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface ComputerScreenInfo {
  readonly width: number;
  readonly height: number;
  readonly frontmostApp: string | null;
}

export interface ComputerScreenshotResult {
  readonly path: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly byteLength: number;
}

export type ComputerMouseButton = "left" | "right";
export type ComputerKeyModifier = "command" | "shift" | "option" | "control";

export interface ComputerUseServiceShape {
  readonly screenInfo: (input?: {
    readonly includeFrontmostApp?: boolean | undefined;
  }) => Effect.Effect<ComputerScreenInfo, ComputerUseError>;
  readonly screenshot: (input: {
    readonly display?: number | undefined;
    readonly region?:
      | { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
      | undefined;
    readonly leaseOwner?: string | undefined;
  }) => Effect.Effect<ComputerScreenshotResult, ComputerUseError>;
  readonly click: (input: {
    readonly x: number;
    readonly y: number;
    readonly button?: ComputerMouseButton | undefined;
    readonly clicks?: number | undefined;
    readonly leaseOwner?: string | undefined;
  }) => Effect.Effect<
    { readonly ok: true; readonly x: number; readonly y: number },
    ComputerUseError
  >;
  readonly type: (input: {
    readonly text: string;
    readonly leaseOwner?: string | undefined;
  }) => Effect.Effect<{ readonly ok: true; readonly characters: number }, ComputerUseError>;
  readonly key: (input: {
    readonly key: string;
    readonly modifiers?: ReadonlyArray<ComputerKeyModifier> | undefined;
    readonly leaseOwner?: string | undefined;
  }) => Effect.Effect<{ readonly ok: true; readonly key: string }, ComputerUseError>;
  readonly scroll: (input: {
    readonly x: number;
    readonly y: number;
    readonly deltaY: number;
    readonly deltaX?: number | undefined;
    readonly leaseOwner?: string | undefined;
  }) => Effect.Effect<{ readonly ok: true }, ComputerUseError>;
}

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  ComputerUseServiceShape
>()("t3/computerUse/ComputerUseService") {}

const SPECIAL_KEY_CODES: Readonly<Record<string, number>> = {
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  delete: 51,
  backspace: 51,
  escape: 53,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

const MODIFIER_SYNTAX: Readonly<Record<ComputerKeyModifier, string>> = {
  command: "command down",
  shift: "shift down",
  option: "option down",
  control: "control down",
};

const decodeJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      width: Schema.Number,
      height: Schema.Number,
      frontmostApp: Schema.NullOr(Schema.String),
    }),
  ),
);

function escapeAppleScriptString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    return code === "EPERM";
  }
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
}

function classifyOsascriptFailure(stderr: string): ComputerUseError {
  const lower = stderr.toLowerCase();
  if (
    lower.includes("t3_accessibility_denied") ||
    lower.includes("not allowed assistive access") ||
    lower.includes("assistive") ||
    lower.includes("1002") ||
    lower.includes("not authorized to send apple events")
  ) {
    return new ComputerUseError({
      code: "permission_denied",
      detail:
        "macOS Accessibility or Automation permission is required. Enable it in System Settings -> Privacy & Security -> Accessibility for the T3 Code server process.",
    });
  }
  return new ComputerUseError({
    code: "execution_failed",
    detail: stderr.trim() || "osascript failed.",
  });
}

const decodePreflightJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      granted: Schema.optional(Schema.Boolean),
      width: Schema.optional(Schema.Number),
      height: Schema.optional(Schema.Number),
    }),
  ),
);

const MAX_RETAINED_SCREENSHOTS = 20;
const SCREENSHOT_MAX_AGE_MS = 15 * 60 * 1000;
const SCREEN_LOCK_LEASE_MS = 45_000;

const parseHolderPid = (content: string): number | null => {
  const trimmed = content.trim();
  if (trimmed.length === 0) return null;
  // Accept only bare PID files or our own lock format so unrelated text starting with digits is never evicted.
  const match = /^(\d+)(?:\s+t3-computer-use\s+\S+)?$/.exec(trimmed);
  if (match === null) return null;
  const pid = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
};

const isEexistError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === "EEXIST";

const make = Effect.fn("ComputerUseService.make")(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runner = yield* ProcessRunner.make().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  const inProcessLock = Semaphore.makeUnsafe(1);

  const homeDir = env.HOME ?? env.USERPROFILE ?? "/tmp";
  const screenLockPath = path.join(homeDir, ".local", "state", "screen.lock");
  const screenshotDir = path.join(env.TMPDIR ?? "/tmp", "t3-computer-use");

  const assertEnabled = Effect.fn("ComputerUseService.assertEnabled")(function* () {
    if (platform !== "darwin") {
      return yield* new ComputerUseError({
        code: "unsupported_platform",
        detail: "Computer Use is currently supported on macOS environments only.",
      });
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ComputerUseError({
            code: "execution_failed",
            detail: cause.message,
          }),
      ),
    );
    if (!current.computerUseEnabled) {
      return yield* new ComputerUseError({
        code: "disabled",
        detail: "Computer Use is turned off on this machine. Enable it in Settings -> Labs.",
      });
    }
  });

  const acquireLockFile = Effect.fn("ComputerUseService.acquireLockFile")(function* () {
    yield* fileSystem
      .makeDirectory(path.dirname(screenLockPath), { recursive: true })
      .pipe(Effect.ignore);

    const token = yield* random.uuidV4();
    const lockContent = `${process.pid} t3-computer-use ${token}\n`;

    for (let attempt = 0; attempt < 3; attempt++) {
      const created = yield* Effect.tryPromise({
        try: async () => {
          const handle = await NodeFSP.open(screenLockPath, "wx", 0o600);
          try {
            await handle.writeFile(lockContent, "utf8");
          } finally {
            await handle.close();
          }
          return true as const;
        },
        catch: (error): "eexist" | ComputerUseError =>
          isEexistError(error)
            ? "eexist"
            : new ComputerUseError({
                code: "execution_failed",
                detail: `Could not acquire screen lock ${screenLockPath}: ${error instanceof Error ? error.message : String(error)}`,
              }),
      }).pipe(
        Effect.catchIf(
          (error): error is "eexist" => error === "eexist",
          () => Effect.succeed(false as const),
        ),
      );
      if (created) return lockContent;

      const existing = yield* fileSystem
        .readFileString(screenLockPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (existing === null) continue;

      const holderPid = parseHolderPid(existing);
      if (holderPid === null) {
        return yield* new ComputerUseError({
          code: "screen_locked",
          detail: `The console screen is currently locked via ${screenLockPath}.`,
        });
      }
      if (holderPid === process.pid || isProcessAlive(holderPid)) {
        return yield* new ComputerUseError({
          code: "screen_locked",
          detail: `The console screen is currently locked by another process (PID ${holderPid}) via ${screenLockPath}.`,
        });
      }

      // Recover a provably stale lock only if its contents have not changed since inspection.
      const recheck = yield* fileSystem
        .readFileString(screenLockPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (recheck === existing) {
        yield* fileSystem.remove(screenLockPath).pipe(Effect.ignore);
      }
    }

    return yield* new ComputerUseError({
      code: "screen_locked",
      detail: `The console screen is currently locked via ${screenLockPath}.`,
    });
  });

  const releaseLockFile = (lockContent: string) =>
    fileSystem.readFileString(screenLockPath).pipe(
      Effect.flatMap((content) =>
        content === lockContent ? fileSystem.remove(screenLockPath) : Effect.void,
      ),
      Effect.ignore,
    );

  let activeLease: {
    readonly owner: string;
    readonly lockContent: string;
    expiresAtMs: number;
  } | null = null;

  const releaseExpiredLease = Effect.fn("ComputerUseService.releaseExpiredLease")(function* (
    force = false,
  ) {
    yield* inProcessLock.withPermits(1)(
      Effect.gen(function* () {
        if (activeLease === null) return;
        const nowMs = yield* Clock.currentTimeMillis;
        if (!force && nowMs < activeLease.expiresAtMs) return;
        const toRelease = activeLease.lockContent;
        activeLease = null;
        yield* releaseLockFile(toRelease);
      }),
    );
  });

  yield* Effect.addFinalizer(() => releaseExpiredLease(true).pipe(Effect.ignore));
  yield* Effect.forkScoped(
    releaseExpiredLease(false).pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced(Duration.seconds(15))),
    ),
  );

  const withScreenLock = Effect.fn("ComputerUseService.withScreenLock")(function* <A>(
    effect: Effect.Effect<A, ComputerUseError>,
    leaseOwner?: string | undefined,
  ): Effect.fn.Return<A, ComputerUseError> {
    return yield* inProcessLock.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (activeLease !== null && nowMs >= activeLease.expiresAtMs) {
          const staleContent = activeLease.lockContent;
          activeLease = null;
          yield* releaseLockFile(staleContent);
        }
        if (leaseOwner === undefined) {
          if (activeLease !== null) {
            return yield* new ComputerUseError({
              code: "screen_locked",
              detail: `The console screen is currently leased by thread ${activeLease.owner}.`,
            });
          }
          return yield* Effect.acquireUseRelease(acquireLockFile(), () => effect, releaseLockFile);
        }
        if (activeLease !== null && activeLease.owner !== leaseOwner) {
          return yield* new ComputerUseError({
            code: "screen_locked",
            detail: `The console screen is currently leased by thread ${activeLease.owner}. Wait for its turn to finish before taking control.`,
          });
        }
        if (activeLease === null) {
          const lockContent = yield* acquireLockFile();
          activeLease = {
            owner: leaseOwner,
            lockContent,
            expiresAtMs: nowMs + SCREEN_LOCK_LEASE_MS,
          };
        } else {
          activeLease.expiresAtMs = nowMs + SCREEN_LOCK_LEASE_MS;
        }
        return yield* effect.pipe(
          Effect.ensuring(
            Clock.currentTimeMillis.pipe(
              Effect.tap((doneMs) =>
                Effect.sync(() => {
                  if (activeLease?.owner === leaseOwner) {
                    activeLease.expiresAtMs = doneMs + SCREEN_LOCK_LEASE_MS;
                  }
                }),
              ),
              Effect.ignore,
            ),
          ),
        );
      }),
    );
  });

  const pruneOldScreenshots = Effect.fn("ComputerUseService.pruneOldScreenshots")(function* () {
    const entries = yield* fileSystem
      .readDirectory(screenshotDir)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    const pngs = entries.filter((name) => name.startsWith("screen-") && name.endsWith(".png"));
    if (pngs.length === 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const stats: Array<{ readonly filePath: string; readonly mtimeMs: number }> = [];
    for (const name of pngs) {
      const filePath = path.join(screenshotDir, name);
      const info = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
      const mtimeMs = info !== null && info.mtime._tag === "Some" ? info.mtime.value.getTime() : 0;
      if (mtimeMs > 0 && nowMs - mtimeMs > SCREENSHOT_MAX_AGE_MS) {
        yield* fileSystem.remove(filePath).pipe(Effect.ignore);
      } else {
        stats.push({ filePath, mtimeMs });
      }
    }
    if (stats.length > MAX_RETAINED_SCREENSHOTS) {
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of stats.slice(MAX_RETAINED_SCREENSHOTS)) {
        yield* fileSystem.remove(stale.filePath).pipe(Effect.ignore);
      }
    }
  });

  const runCommand = (command: string, args: ReadonlyArray<string>, timeoutMs = 15_000) =>
    runner
      .run({
        command,
        args,
        timeout: `${timeoutMs} millis`,
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ComputerUseError({
              code: "execution_failed",
              detail: `Could not run ${command}: ${cause.message}`,
            }),
        ),
      );

  const screenInfo = Effect.fn("ComputerUseService.screenInfo")(function* (input?: {
    readonly includeFrontmostApp?: boolean | undefined;
  }) {
    yield* assertEnabled();
    const includeFrontmostApp = input?.includeFrontmostApp !== false;
    const script = [
      'ObjC.import("CoreGraphics");',
      ...(includeFrontmostApp ? ['ObjC.import("AppKit");'] : []),
      "const bounds = $.CGDisplayBounds($.CGMainDisplayID());",
      ...(includeFrontmostApp
        ? [
            "const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
            "const appName = app && app.localizedName ? ObjC.unwrap(app.localizedName) : null;",
          ]
        : ["const appName = null;"]),
      "JSON.stringify({ width: Math.round(bounds.size.width), height: Math.round(bounds.size.height), frontmostApp: appName });",
    ].join("\n");
    const output = yield* runCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", script]);
    if (output.timedOut || output.code !== 0) {
      return yield* classifyOsascriptFailure(output.stderr);
    }
    const decoded = decodeJsonObject(output.stdout.trim());
    if (decoded._tag === "None") {
      return yield* new ComputerUseError({
        code: "execution_failed",
        detail: "Could not parse display bounds from macOS.",
      });
    }
    return decoded.value;
  });

  const screenshot = Effect.fn("ComputerUseService.screenshot")(function* (input: {
    readonly display?: number | undefined;
    readonly region?:
      | { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
      | undefined;
    readonly leaseOwner?: string | undefined;
  }) {
    yield* assertEnabled();
    return yield* withScreenLock(
      Effect.gen(function* () {
        const preflightScript = [
          'ObjC.import("CoreGraphics");',
          "const bounds = $.CGDisplayBounds($.CGMainDisplayID());",
          "JSON.stringify({ granted: Boolean($.CGPreflightScreenCaptureAccess()), width: Math.round(bounds.size.width), height: Math.round(bounds.size.height) });",
        ].join("\n");
        const preflightOut = yield* runCommand("/usr/bin/osascript", [
          "-l",
          "JavaScript",
          "-e",
          preflightScript,
        ]);
        let logicalWidth: number | null = input.region
          ? Math.max(1, Math.round(input.region.width))
          : null;
        let logicalHeight: number | null = input.region
          ? Math.max(1, Math.round(input.region.height))
          : null;
        if (!preflightOut.timedOut && preflightOut.code === 0) {
          const parsedOpt = decodePreflightJson(preflightOut.stdout.trim());
          if (parsedOpt._tag === "Some") {
            const parsed = parsedOpt.value;
            if (parsed.granted === false) {
              return yield* new ComputerUseError({
                code: "permission_denied",
                detail:
                  "macOS Screen Recording permission is required. Enable it in System Settings -> Privacy & Security -> Screen Recording.",
              });
            }
            if (logicalWidth === null && typeof parsed.width === "number" && parsed.width > 0) {
              logicalWidth = parsed.width;
            }
            if (logicalHeight === null && typeof parsed.height === "number" && parsed.height > 0) {
              logicalHeight = parsed.height;
            }
          }
        }
        yield* fileSystem.makeDirectory(screenshotDir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ComputerUseError({
                code: "execution_failed",
                detail: `Could not create screenshot directory: ${cause.message}`,
              }),
          ),
        );
        yield* pruneOldScreenshots();
        const id = yield* random.uuidV4();
        const filePath = path.join(screenshotDir, `screen-${id.slice(0, 12)}.png`);
        const args: Array<string> = ["-x", "-t", "png"];
        if (input.display !== undefined) {
          args.push("-D", String(Math.max(1, Math.floor(input.display))));
        }
        if (input.region !== undefined) {
          const { x, y, width, height } = input.region;
          args.push(
            "-R",
            `${Math.round(x)},${Math.round(y)},${Math.max(1, Math.round(width))},${Math.max(1, Math.round(height))}`,
          );
        }
        args.push(filePath);
        const output = yield* runCommand("/usr/sbin/screencapture", args, 15_000);
        if (output.timedOut || output.code !== 0) {
          const detail = output.stderr.trim();
          const isPermission =
            detail.toLowerCase().includes("could not create image from display") ||
            detail.toLowerCase().includes("permission");
          return yield* new ComputerUseError({
            code: isPermission ? "permission_denied" : "execution_failed",
            detail: isPermission
              ? "macOS Screen Recording permission is required. Enable it in System Settings -> Privacy & Security -> Screen Recording."
              : detail || "screencapture failed.",
          });
        }
        let bytes = yield* fileSystem.readFile(filePath).pipe(
          Effect.mapError(
            (cause) =>
              new ComputerUseError({
                code: "execution_failed",
                detail: `Could not read captured screenshot: ${cause.message}`,
              }),
          ),
        );
        let dims = parsePngDimensions(bytes);
        // Downscale HiDPI captures to logical display points so screenshot pixels match click coordinates 1:1.
        if (
          dims !== null &&
          logicalWidth !== null &&
          logicalHeight !== null &&
          (dims.width > logicalWidth || dims.height > logicalHeight)
        ) {
          const resized = yield* runCommand(
            "/usr/bin/sips",
            ["-z", String(logicalHeight), String(logicalWidth), filePath],
            10_000,
          ).pipe(Effect.orElseSucceed(() => null));
          if (resized !== null && !resized.timedOut && resized.code === 0) {
            const resizedBytes = yield* fileSystem
              .readFile(filePath)
              .pipe(Effect.orElseSucceed(() => bytes));
            bytes = resizedBytes;
            dims = parsePngDimensions(bytes) ?? dims;
          }
        }
        return {
          path: filePath,
          width: dims?.width ?? null,
          height: dims?.height ?? null,
          byteLength: bytes.byteLength,
        };
      }),
      input.leaseOwner,
    );
  });

  const click = Effect.fn("ComputerUseService.click")(function* (input: {
    readonly x: number;
    readonly y: number;
    readonly button?: ComputerMouseButton | undefined;
    readonly clicks?: number | undefined;
    readonly leaseOwner?: string | undefined;
  }) {
    yield* assertEnabled();
    const x = Math.round(input.x);
    const y = Math.round(input.y);
    const button = input.button ?? "left";
    const clicks = Math.max(1, Math.min(3, Math.floor(input.clicks ?? 1)));
    const downType = button === "right" ? "$.kCGEventRightMouseDown" : "$.kCGEventLeftMouseDown";
    const upType = button === "right" ? "$.kCGEventRightMouseUp" : "$.kCGEventLeftMouseUp";
    const cgButton = button === "right" ? "$.kCGMouseButtonRight" : "$.kCGMouseButtonLeft";
    const script = [
      'ObjC.import("CoreGraphics");',
      'if (!$.CGPreflightPostEventAccess()) { throw new Error("T3_ACCESSIBILITY_DENIED"); }',
      `const pt = $.CGPointMake(${x}, ${y});`,
      `for (let c = 1; c <= ${clicks}; c++) {`,
      `  const down = $.CGEventCreateMouseEvent(null, ${downType}, pt, ${cgButton});`,
      `  $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, c);`,
      "  $.CGEventPost($.kCGHIDEventTap, down);",
      `  const up = $.CGEventCreateMouseEvent(null, ${upType}, pt, ${cgButton});`,
      `  $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, c);`,
      "  $.CGEventPost($.kCGHIDEventTap, up);",
      "}",
    ].join("\n");
    return yield* withScreenLock(
      Effect.gen(function* () {
        const output = yield* runCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", script]);
        if (output.timedOut || output.code !== 0) {
          return yield* classifyOsascriptFailure(output.stderr);
        }
        return { ok: true as const, x, y };
      }),
      input.leaseOwner,
    );
  });

  const type = Effect.fn("ComputerUseService.type")(function* (input: {
    readonly text: string;
    readonly leaseOwner?: string | undefined;
  }) {
    yield* assertEnabled();
    if (input.text.length === 0) {
      return { ok: true as const, characters: 0 };
    }
    const escaped = escapeAppleScriptString(input.text);
    const script = `tell application "System Events" to keystroke "${escaped}"`;
    return yield* withScreenLock(
      Effect.gen(function* () {
        const output = yield* runCommand("/usr/bin/osascript", ["-e", script]);
        if (output.timedOut || output.code !== 0) {
          return yield* classifyOsascriptFailure(output.stderr);
        }
        return { ok: true as const, characters: input.text.length };
      }),
      input.leaseOwner,
    );
  });

  const key = Effect.fn("ComputerUseService.key")(function* (input: {
    readonly key: string;
    readonly modifiers?: ReadonlyArray<ComputerKeyModifier> | undefined;
    readonly leaseOwner?: string | undefined;
  }) {
    yield* assertEnabled();
    const normalized = input.key.trim().toLowerCase();
    const mods = (input.modifiers ?? []).map((mod) => MODIFIER_SYNTAX[mod]);
    const usingClause = mods.length > 0 ? ` using {${mods.join(", ")}}` : "";
    const specialCode = SPECIAL_KEY_CODES[normalized];
    let script: string;
    if (specialCode !== undefined) {
      script = `tell application "System Events" to key code ${specialCode}${usingClause}`;
    } else if (input.key.length === 1) {
      script = `tell application "System Events" to keystroke "${escapeAppleScriptString(input.key)}"${usingClause}`;
    } else {
      return yield* new ComputerUseError({
        code: "invalid_input",
        detail: `Unsupported key '${input.key}'. Use a single character or a named key (return, tab, escape, space, delete, up, down, left, right, f1-f12).`,
      });
    }
    return yield* withScreenLock(
      Effect.gen(function* () {
        const output = yield* runCommand("/usr/bin/osascript", ["-e", script]);
        if (output.timedOut || output.code !== 0) {
          return yield* classifyOsascriptFailure(output.stderr);
        }
        return { ok: true as const, key: input.key };
      }),
      input.leaseOwner,
    );
  });

  const scroll = Effect.fn("ComputerUseService.scroll")(function* (input: {
    readonly x: number;
    readonly y: number;
    readonly deltaY: number;
    readonly deltaX?: number | undefined;
    readonly leaseOwner?: string | undefined;
  }) {
    yield* assertEnabled();
    const x = Math.round(input.x);
    const y = Math.round(input.y);
    const deltaY = Math.round(input.deltaY);
    const deltaX = Math.round(input.deltaX ?? 0);
    const script = [
      'ObjC.import("CoreGraphics");',
      'if (!$.CGPreflightPostEventAccess()) { throw new Error("T3_ACCESSIBILITY_DENIED"); }',
      `const pt = $.CGPointMake(${x}, ${y});`,
      "const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);",
      "$.CGEventPost($.kCGHIDEventTap, move);",
      `const wheel = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitPixel, 2, ${deltaY}, ${deltaX});`,
      "$.CGEventPost($.kCGHIDEventTap, wheel);",
    ].join("\n");
    return yield* withScreenLock(
      Effect.gen(function* () {
        const output = yield* runCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", script]);
        if (output.timedOut || output.code !== 0) {
          return yield* classifyOsascriptFailure(output.stderr);
        }
        return { ok: true as const };
      }),
      input.leaseOwner,
    );
  });

  return ComputerUseService.of({
    screenInfo,
    screenshot,
    click,
    type,
    key,
    scroll,
  });
});

export const layer = Layer.effect(ComputerUseService, make());

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ComputerUseService from "./ComputerUseService.ts";

function makeComputerUseTestLayer(options: {
  readonly platform: NodeJS.Platform;
  readonly enabled: boolean;
  readonly homeDir: string;
}) {
  const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      computerUseEnabled: options.enabled,
    }),
  });
  const spawnerLayer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("Unexpected process spawn in guard test")),
  );
  return ComputerUseService.layer.pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, options.platform),
        Layer.succeed(HostProcess.Environment, { HOME: options.homeDir, TMPDIR: options.homeDir }),
        settingsLayer,
        spawnerLayer,
      ),
    ),
  );
}

describe("ComputerUseService", () => {
  it.effect("refuses calls when computerUseEnabled is false (default)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cu-disabled-" });
      const error = yield* Effect.flatMap(ComputerUseService.ComputerUseService, (svc) =>
        svc.screenInfo(),
      ).pipe(
        Effect.flip,
        Effect.provide(
          makeComputerUseTestLayer({ platform: "darwin", enabled: false, homeDir: tmp }),
        ),
      );
      expect(error.code).toBe("disabled");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses calls on non-macOS platforms", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cu-linux-" });
      const error = yield* Effect.flatMap(ComputerUseService.ComputerUseService, (svc) =>
        svc.click({ x: 10, y: 10 }),
      ).pipe(
        Effect.flip,
        Effect.provide(
          makeComputerUseTestLayer({ platform: "linux", enabled: true, homeDir: tmp }),
        ),
      );
      expect(error.code).toBe("unsupported_platform");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("respects ~/.local/state/screen.lock when held by another live PID", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cu-lock-" });
      const lockDir = path.join(tmp, ".local", "state");
      yield* fs.makeDirectory(lockDir, { recursive: true });
      // PID 1 (launchd/init) is always alive and distinct from process.pid.
      yield* fs.writeFileString(path.join(lockDir, "screen.lock"), "1 external-session\n");

      const error = yield* Effect.flatMap(ComputerUseService.ComputerUseService, (svc) =>
        svc.click({ x: 10, y: 10 }),
      ).pipe(
        Effect.flip,
        Effect.provide(
          makeComputerUseTestLayer({ platform: "darwin", enabled: true, homeDir: tmp }),
        ),
      );
      expect(error.code).toBe("screen_locked");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("hides computer use MCP tools when disabled and exposes them when enabled", () =>
    Effect.gen(function* () {
      const issuedAt = yield* Clock.currentTimeMillis;
      const baseScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-1"),
        capabilities: new Set(),
        issuedAt,
        requestNamespace: "test",
        thread: {
          threadId: ThreadId.make("t-1"),
          providerSessionId: "sess-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
      };
      const hidden = yield* Effect.sync(McpInvocationContext.hiddenWhenComputerUseDisabled).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...baseScope,
          computerUse: false,
        }),
      );
      expect(hidden).toBe(false);

      const visible = yield* Effect.sync(McpInvocationContext.hiddenWhenComputerUseDisabled).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...baseScope,
          computerUse: true,
        }),
      );
      expect(visible).toBe(true);
    }),
  );
});

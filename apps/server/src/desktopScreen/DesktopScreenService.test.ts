import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  type DesktopDisplay,
  type DesktopDisplayId,
  DesktopScreenDriverError,
} from "@t3tools/contracts/desktopScreen";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  DesktopDriver,
  type DesktopDragCommand,
  type DesktopDriverSession,
  type DesktopFrame,
  type DesktopMouseCommand,
  DriverPacketDecoder,
} from "./DesktopDriver.ts";
import { DesktopScreenService, makeLayer } from "./DesktopScreenService.ts";

const makeTestEnv = (options?: {
  readonly enabled?: boolean;
  readonly idleShutdownDelay?: "50 millis" | "60 seconds";
  readonly mode?: "physical" | "virtual";
  readonly failStartStream?: boolean;
  readonly failCaptureAfter?: number;
  readonly failMouse?: boolean;
}) => {
  let settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    desktopScreenEnabled: options?.enabled ?? true,
  };
  let driverOpenCount = 0;
  let driverCloseCount = 0;
  let releaseAllCount = 0;
  let captureCount = 0;
  let activeExitDeferred: Deferred.Deferred<string> | null = null;
  const mouseCalls: DesktopMouseCommand[] = [];
  const dragCalls: DesktopDragCommand[] = [];
  const displays: DesktopDisplay[] = [
    {
      id: "1" as DesktopDisplayId,
      name: "Primary",
      isPrimary: true,
      logicalWidth: 1920,
      logicalHeight: 1080,
      pixelWidth: 3840,
      pixelHeight: 2160,
      originX: 0,
      originY: 0,
      scaleFactor: 2,
    },
  ];
  const mode = options?.mode ?? "physical";

  const fakeSettings = Layer.succeed(ServerSettingsService, {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Effect.sync(() => settings),
    updateSettings: (patch: unknown) =>
      Effect.sync(() => {
        settings = { ...settings, ...(patch as Partial<ServerSettings>) } as ServerSettings;
        return settings;
      }),
    streamChanges: Stream.empty,
  } as unknown as ServerSettingsService["Service"]);

  const fakeDriver = Layer.succeed(DesktopDriver, {
    platform: mode === "virtual" ? "linux" : "darwin",
    open: Effect.acquireRelease(
      Effect.gen(function* () {
        driverOpenCount += 1;
        const frameQueue = yield* Queue.sliding<DesktopFrame>(2);
        const exitedDeferred = yield* Deferred.make<string>();
        activeExitDeferred = exitedDeferred;
        const session: DesktopDriverSession = {
          mode,
          listDisplays: Effect.succeed(displays),
          checkPermissions: Effect.succeed({
            screenRecording: "granted",
            accessibility: "granted",
          }),
          requestPermissions: Effect.succeed({
            screenRecording: "granted",
            accessibility: "granted",
          }),
          startStream: () =>
            options?.failStartStream
              ? Effect.fail(
                  new DesktopScreenDriverError({
                    operation: "startStream",
                    message: "simulated startStream failure",
                  }),
                )
              : Effect.void,
          stopStream: Effect.void,
          captureFrame: (opts) =>
            Effect.suspend(() => {
              if (
                options?.failCaptureAfter !== undefined &&
                captureCount >= options.failCaptureAfter
              ) {
                return Effect.fail(
                  new DesktopScreenDriverError({
                    operation: "captureFrame",
                    message: "simulated capture failure",
                  }),
                );
              }
              captureCount += 1;
              return Effect.succeed({
                data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
                displayId: opts.displayId,
                // Simulate a 1920x1080 logical display downscaled to 1280x720 image pixels.
                pixelWidth: 1280,
                pixelHeight: 720,
                logicalWidth: 1920,
                logicalHeight: 1080,
                capturedAtMs: 0,
              });
            }),
          mouse: (cmd) =>
            options?.failMouse
              ? Effect.fail(
                  new DesktopScreenDriverError({
                    operation: "mouse",
                    message: "simulated mouse failure",
                  }),
                )
              : Effect.sync(() => {
                  mouseCalls.push(cmd);
                }),
          drag: (cmd) =>
            Effect.sync(() => {
              dragCalls.push(cmd);
            }),
          scroll: () => Effect.void,
          key: () => Effect.void,
          type: () => Effect.void,
          releaseAll: Effect.sync(() => {
            releaseAllCount += 1;
          }),
          frames: Stream.fromQueue(frameQueue),
          exited: Deferred.await(exitedDeferred),
        };
        return session;
      }),
      () =>
        Effect.sync(() => {
          driverCloseCount += 1;
        }),
    ),
  });

  const serviceLayer = makeLayer({
    idleShutdownDelay: options?.idleShutdownDelay ?? "60 seconds",
  }).pipe(Layer.provide(Layer.merge(fakeDriver, fakeSettings)));

  return {
    serviceLayer,
    mouseCalls,
    dragCalls,
    getDriverOpenCount: () => driverOpenCount,
    getDriverCloseCount: () => driverCloseCount,
    getReleaseAllCount: () => releaseAllCount,
    getCaptureCount: () => captureCount,
    crashActiveDriver: (reason = "simulated crash") => {
      if (activeExitDeferred) {
        Deferred.doneUnsafe(activeExitDeferred, Exit.succeed(reason));
      }
    },
  };
};

const layerThreadShell = (runtimeMode: () => "full-access" | "auto") =>
  Layer.effect(
    ThreadManagementService,
    Effect.map(ThreadManagementService, (real) =>
      ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          Effect.succeed(
            McpToolAccessTestkit.liveThreadShell(threadId, { runtimeMode: runtimeMode() }),
          ),
      }),
    ),
  ).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "desktop-screen" })));

describe("DriverPacketDecoder", () => {
  it("decodes chunked JSON and binary frame packets across boundaries", () => {
    const decoder = new DriverPacketDecoder();
    const jsonBytes = Buffer.from(JSON.stringify({ id: 1, ok: true }));
    const p1 = Buffer.concat([Buffer.from([0x01]), Buffer.alloc(4), jsonBytes]);
    p1.writeUInt32BE(jsonBytes.length, 1);

    const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
    const header = Buffer.alloc(16);
    header.writeUInt32BE(1280, 0);
    header.writeUInt32BE(720, 4);
    header.writeUInt32BE(1920, 8);
    header.writeUInt32BE(1080, 12);
    const framePayload = Buffer.concat([header, jpeg]);
    const p2 = Buffer.concat([Buffer.from([0x02]), Buffer.alloc(4), framePayload]);
    p2.writeUInt32BE(framePayload.length, 1);

    const captureHeader = Buffer.alloc(20);
    captureHeader.writeUInt32BE(42, 0);
    captureHeader.writeUInt32BE(1280, 4);
    captureHeader.writeUInt32BE(720, 8);
    captureHeader.writeUInt32BE(1920, 12);
    captureHeader.writeUInt32BE(1080, 16);
    const capturePayload = Buffer.concat([captureHeader, jpeg]);
    const p3 = Buffer.concat([Buffer.from([0x03]), Buffer.alloc(4), capturePayload]);
    p3.writeUInt32BE(capturePayload.length, 1);

    const combined = Buffer.concat([p1, p2, p3]);
    const partA = combined.subarray(0, 9);
    const partB = combined.subarray(9, p1.length + p2.length + 12);
    const partC = combined.subarray(p1.length + p2.length + 12);
    const out = [...decoder.push(partA), ...decoder.push(partB), ...decoder.push(partC)];

    assert.strictEqual(out.length, 3);
    assert.strictEqual(out[0]?.type, 0x01);
    assert.strictEqual(out[1]?.type, 0x02);
    assert.strictEqual(out[2]?.type, 0x03);
    if (out[1]?.type === 0x02) {
      assert.strictEqual(out[1].pixelWidth, 1280);
      assert.strictEqual(out[1].logicalWidth, 1920);
      assert.strictEqual(out[1].jpeg.byteLength, jpeg.byteLength);
    }
    if (out[2]?.type === 0x03) {
      assert.strictEqual(out[2].id, 42);
      assert.strictEqual(out[2].pixelWidth, 1280);
      assert.strictEqual(out[2].logicalHeight, 1080);
      assert.strictEqual(out[2].jpeg.byteLength, jpeg.byteLength);
    }
  });
});

describe("DesktopScreenService", () => {
  it.effect("rejects operations when desktopScreenEnabled is false", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({ enabled: false });
      const exit = yield* Effect.gen(function* () {
        const service = yield* DesktopScreenService;
        return yield* service.agentScreenInfo("agent-1");
      }).pipe(Effect.provide(env.serviceLayer), Effect.exit);

      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect(
    "requires a screenshot first and scales agent coordinates even after idle restart",
    () =>
      Effect.gen(function* () {
        const env = makeTestEnv({ enabled: true, idleShutdownDelay: "50 millis" });
        yield* Effect.gen(function* () {
          const service = yield* DesktopScreenService;

          // Clicking before any screenshot must fail clearly instead of sending raw pixels.
          const noShotExit = yield* service
            .agentMouse("agent-1", { action: "click", x: 640, y: 360 })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(noShotExit));

          // Capture returns 1280x720 image for a 1920x1080 logical display (1.5x ratio).
          const shot = yield* service.agentScreenshot("agent-1");
          assert.strictEqual(shot.pixelWidth, 1280);
          assert.strictEqual(shot.logicalWidth, 1920);

          // Let the driver stop on idle (60s in prod, 50ms here) while the agent thinks.
          yield* TestClock.adjust("150 millis");
          yield* Effect.yieldNow;
          assert.strictEqual(env.getDriverCloseCount(), 1);

          // Center of screenshot (640, 360) must still scale to (960, 540) after restart.
          yield* service.agentMouse("agent-1", { action: "click", x: 640, y: 360 });
          assert.strictEqual(env.getDriverOpenCount(), 2);
          assert.strictEqual(env.mouseCalls.length, 1);
          assert.strictEqual(env.mouseCalls[0]?.x, 960);
          assert.strictEqual(env.mouseCalls[0]?.y, 540);

          yield* service.agentDrag("agent-1", { fromX: 100, fromY: 100, toX: 640, toY: 360 });
          assert.strictEqual(env.dragCalls.length, 1);
          assert.strictEqual(env.dragCalls[0]?.fromX, 150);
          assert.strictEqual(env.dragCalls[0]?.fromY, 150);
          assert.strictEqual(env.dragCalls[0]?.toX, 960);
          assert.strictEqual(env.dragCalls[0]?.toY, 540);
        }).pipe(Effect.provide(env.serviceLayer));
      }),
  );

  it.effect(
    "enforces human takeover, releases held inputs on handBack, and blocks read-only ops",
    () =>
      Effect.gen(function* () {
        const env = makeTestEnv({ enabled: true });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DesktopScreenService;
            yield* service.agentScreenshot("agent-1");

            const viewer = yield* service.attachViewer({ canOperate: true });
            const readOnly = yield* service.attachViewer({ canOperate: false });

            // Read-only viewer must not restart the driver via recheckPermissions.
            const openBefore = env.getDriverOpenCount();
            yield* readOnly.input({ type: "recheckPermissions" });
            assert.strictEqual(env.getDriverOpenCount(), openBefore);

            yield* viewer.input({ type: "takeControl" });
            const blockedExit = yield* service
              .agentMouse("agent-1", { action: "click", x: 100, y: 100 })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(blockedExit));
            assert.strictEqual(env.mouseCalls.length, 0);

            yield* viewer.input({ type: "handBack" });
            assert.isAtLeast(env.getReleaseAllCount(), 1);
            yield* service.agentMouse("agent-1", { action: "click", x: 100, y: 100 });
            assert.strictEqual(env.mouseCalls.length, 1);
          }),
        ).pipe(Effect.provide(env.serviceLayer));
      }),
  );

  it.effect(
    "cleans up viewer on startStream failure so idle shutdown still runs (no phantom viewer)",
    () =>
      Effect.gen(function* () {
        const env = makeTestEnv({
          enabled: true,
          idleShutdownDelay: "50 millis",
          failStartStream: true,
        });
        yield* Effect.gen(function* () {
          const service = yield* DesktopScreenService;
          const exit = yield* Effect.scoped(service.attachViewer({ canOperate: true })).pipe(
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.strictEqual(env.getDriverOpenCount(), 1);

          yield* TestClock.adjust("150 millis");
          yield* Effect.yieldNow;
          assert.strictEqual(env.getDriverCloseCount(), 1);
        }).pipe(Effect.provide(env.serviceLayer));
      }),
  );

  it.effect("keeps virtual Xvfb driver alive across idle delay so agent GUI apps survive", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({
        enabled: true,
        idleShutdownDelay: "50 millis",
        mode: "virtual",
      });
      yield* Effect.gen(function* () {
        const service = yield* DesktopScreenService;
        yield* service.agentScreenInfo("agent-1");
        assert.strictEqual(env.getDriverOpenCount(), 1);

        yield* TestClock.adjust("150 millis");
        yield* Effect.yieldNow;
        assert.strictEqual(env.getDriverCloseCount(), 0);
      }).pipe(Effect.provide(env.serviceLayer));
    }),
  );

  it.effect("recovers automatically after unexpected driver crash", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({ enabled: true });
      yield* Effect.gen(function* () {
        const service = yield* DesktopScreenService;
        yield* service.agentScreenInfo("agent-1");
        assert.strictEqual(env.getDriverOpenCount(), 1);

        env.crashActiveDriver("killed");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.strictEqual(env.getDriverCloseCount(), 1);

        // Next operation cleanly spawns a fresh driver session.
        yield* service.agentScreenInfo("agent-1");
        assert.strictEqual(env.getDriverOpenCount(), 2);
      }).pipe(Effect.provide(env.serviceLayer));
    }),
  );

  it.effect(
    "propagates desktopScreenEnabled through the real MCP HTTP middleware for tools/list",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const token = "thread-token-desktop-screen";
          const envId = EnvironmentId.make("env-mcp-http");
          const scope: McpInvocationContext.McpThreadInvocationScope = {
            environmentId: envId,
            requestNamespace: "provider-session",
            thread: {
              threadId: ThreadId.make("thread-mcp-http"),
              providerSessionId: "provider-session",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const mockThreads = layerThreadShell(() => "full-access");
          const env = makeTestEnv({ enabled: true });

          const listToolsForSetting = (desktopScreenEnabled: boolean) =>
            Effect.scoped(
              Effect.gen(function* () {
                const serverLayer = McpHttpServer.layerMcpTransport(
                  McpHttpServer.layerDesktopScreenToolkit,
                ).pipe(
                  Layer.provide(env.serviceLayer),
                  Layer.provide(mockThreads),
                  Layer.provide(ServerSettingsModule.layerTest({ desktopScreenEnabled })),
                  Layer.provide(
                    Layer.succeed(
                      McpSessionRegistry.McpSessionRegistry,
                      McpSessionRegistry.McpSessionRegistry.of({
                        issue: () => Effect.die("unused"),
                        resolve: (presented) =>
                          Effect.succeed(presented === token ? scope : undefined),
                        touch: () => Effect.void,
                        revokeProviderSession: () => Effect.void,
                        revokeThread: () => Effect.void,
                        revokeAll: Effect.void,
                      }),
                    ),
                  ),
                );
                yield* HttpRouter.serve(serverLayer, {
                  disableListenLog: true,
                  disableLogger: true,
                }).pipe(Layer.build);
                const httpClient = (yield* HttpClient.HttpClient).pipe(
                  HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
                );
                const res = yield* httpClient.post("/mcp", {
                  headers: {
                    accept: "application/json, text/event-stream",
                    "mcp-method": "tools/list",
                    "mcp-protocol-version": "2026-07-28",
                  },
                  body: HttpBody.text(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 1,
                      method: "tools/list",
                      params: {
                        _meta: {
                          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                          "io.modelcontextprotocol/clientCapabilities": {},
                          "io.modelcontextprotocol/clientInfo": {
                            name: "mcp-test",
                            version: "1.0.0",
                          },
                        },
                      },
                    }),
                    "application/json",
                  ),
                });
                assert.strictEqual(res.status, 200);
                const body = (yield* res.json) as {
                  readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
                };
                return body.result.tools.map((t) => t.name);
              }),
            ).pipe(Effect.provide(NodeHttpServer.layerTest));

          const disabledTools = yield* listToolsForSetting(false);
          assert.isFalse(disabledTools.some((name) => name.startsWith("computer_")));

          const enabledTools = yield* listToolsForSetting(true);
          assert.include(enabledTools, "computer_screen_info");
          assert.include(enabledTools, "computer_screenshot");
          assert.include(enabledTools, "computer_click");
          assert.include(enabledTools, "computer_drag");
        }),
      ),
  );

  it.effect("enforces full-access and scales coordinates end-to-end through MCP toolkit", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({ enabled: true });
      let callerRuntimeMode: "full-access" | "auto" = "auto";
      const callerThreadId = ThreadId.make("thread-mcp-test");

      const mockThreads = layerThreadShell(() => callerRuntimeMode);

      const mcpLayer = McpHttpServer.layerDesktopScreenToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(env.serviceLayer),
        Layer.provide(mockThreads),
      );

      yield* Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const mcpClient = McpSchema.McpServerClient.of({
          clientId: 1,
          clientCapabilities: {},
          clientInfo: { name: "mcp-test", version: "1.0.0" },
          protocolVersion: "2025-06-18",
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "mcp-test", version: "1.0.0" },
          },
          getClient: Effect.die("unused"),
        });
        const call = (name: string, args: Record<string, unknown>, desktopScreen = true) =>
          mcp.callTool({ name, arguments: args }).pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env-test"),
              capabilities: new Set<never>(),
              issuedAt: 0,
              requestNamespace: "test",
              thread: {
                threadId: callerThreadId,
                providerSessionId: "sess-1",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              client: undefined,
              desktopScreen,
            }),
          );

        // Non-full-access caller must be rejected.
        const denied = yield* call("computer_screen_info", {});
        assert.isTrue(denied.isError === true);

        // Full-access caller gets screenshot and coordinate-scaled click.
        callerRuntimeMode = "full-access";
        const shotRes = yield* call("computer_screenshot", {});
        assert.isFalse(shotRes.isError === true, JSON.stringify(shotRes));

        const clickRes = yield* call("computer_click", { x: 640, y: 360 });
        assert.isFalse(clickRes.isError === true);
        assert.strictEqual(clickRes.content.length, 1);
        assert.strictEqual(env.mouseCalls.length, 1);
        assert.strictEqual(env.mouseCalls[0]?.x, 960);
        assert.strictEqual(env.mouseCalls[0]?.y, 540);

        // Action with screenshot: true and delayMs: 0 returns text metadata + JPEG image block in one round trip.
        const clickWithShot = yield* call("computer_click", {
          x: 640,
          y: 360,
          screenshot: true,
          delayMs: 0,
        });
        assert.isFalse(clickWithShot.isError === true, JSON.stringify(clickWithShot));
        assert.strictEqual(clickWithShot.content.length, 2);
        assert.strictEqual(clickWithShot.content[1]?.type, "image");
        assert.strictEqual(env.getCaptureCount(), 2);
      }).pipe(Effect.provide(mcpLayer));
    }),
  );

  it.effect(
    "returns ok with a note when follow-up screenshot fails or is interrupted by human takeover, while action errors still fail",
    () =>
      Effect.gen(function* () {
        // Case 1: Human takeover during settle delayMs after a completed click must return ok + note, not fail.
        const takeoverEnv = makeTestEnv({ enabled: true });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DesktopScreenService;
            yield* service.agentScreenshot("agent-1");
            assert.strictEqual(takeoverEnv.getCaptureCount(), 1);

            const viewer = yield* service.attachViewer({ canOperate: true });
            const pendingFiber = yield* service
              .agentMouse("agent-1", {
                action: "click",
                x: 640,
                y: 360,
                screenshot: true,
                delayMs: 5_000,
              })
              .pipe(Effect.forkChild);

            // Let the click complete and enter the 5s settle wait.
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.strictEqual(takeoverEnv.mouseCalls.length, 1);
            assert.strictEqual(takeoverEnv.getCaptureCount(), 1);

            // Human takeover must resolve immediately without capturing and without failing the completed click.
            yield* viewer.input({ type: "takeControl" });
            const result = yield* Fiber.join(pendingFiber);
            assert.isUndefined(result.screenshot);
            assert.isDefined(result.note);
            assert.include(result.note!, "Action completed");
            assert.include(result.note!, "Do not repeat the action.");
            assert.strictEqual(takeoverEnv.getCaptureCount(), 1);
          }),
        ).pipe(Effect.provide(takeoverEnv.serviceLayer));

        // Case 2: Follow-up captureFrame driver error returns ok: true without image through MCP,
        // while a failure of the mouse action itself still returns isError: true.
        const captureFailEnv = makeTestEnv({ enabled: true, failCaptureAfter: 1 });
        const callerThreadId = ThreadId.make("thread-mcp-capture-fail");
        const mockThreads = layerThreadShell(() => "full-access");
        const mcpLayer = McpHttpServer.layerDesktopScreenToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(captureFailEnv.serviceLayer),
          Layer.provide(mockThreads),
        );

        yield* Effect.gen(function* () {
          const mcp = yield* McpServer.McpServer;
          const mcpClient = McpSchema.McpServerClient.of({
            clientId: 1,
            clientCapabilities: {},
            clientInfo: { name: "mcp-test", version: "1.0.0" },
            protocolVersion: "2025-06-18",
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "mcp-test", version: "1.0.0" },
            },
            getClient: Effect.die("unused"),
          });
          const call = (name: string, args: Record<string, unknown>) =>
            mcp.callTool({ name, arguments: args }).pipe(
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env-test"),
                capabilities: new Set<never>(),
                issuedAt: 0,
                requestNamespace: "test",
                thread: {
                  threadId: callerThreadId,
                  providerSessionId: "sess-1",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                client: undefined,
                desktopScreen: true,
              }),
            );

          const initialShot = yield* call("computer_screenshot", {});
          assert.isFalse(initialShot.isError === true);

          const clickRes = yield* call("computer_click", {
            x: 640,
            y: 360,
            screenshot: true,
            delayMs: 0,
          });
          assert.isFalse(clickRes.isError === true, JSON.stringify(clickRes));
          assert.strictEqual(clickRes.content.length, 1);
          assert.strictEqual(clickRes.content[0]?.type, "text");
          const parsed = JSON.parse(
            clickRes.content[0]?.type === "text" ? clickRes.content[0].text : "{}",
          ) as { readonly ok?: boolean; readonly note?: string };
          assert.strictEqual(parsed.ok, true);
          assert.include(parsed.note ?? "", "Action completed");
          assert.include(parsed.note ?? "", "simulated capture failure");
          assert.include(parsed.note ?? "", "Do not repeat the action.");
          assert.strictEqual(captureFailEnv.mouseCalls.length, 1);
        }).pipe(Effect.provide(mcpLayer));

        const actionFailEnv = makeTestEnv({ enabled: true, failMouse: true });
        yield* Effect.gen(function* () {
          const service = yield* DesktopScreenService;
          yield* service.agentScreenshot("agent-1");
          const exit = yield* service
            .agentMouse("agent-1", {
              action: "click",
              x: 640,
              y: 360,
              screenshot: true,
              delayMs: 0,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
        }).pipe(Effect.provide(actionFailEnv.serviceLayer));
      }),
  );

  it.effect("honors delayMs after an action even when screenshot is not requested", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({ enabled: true });
      yield* Effect.gen(function* () {
        const service = yield* DesktopScreenService;
        yield* service.agentScreenshot("agent-1");
        assert.strictEqual(env.getCaptureCount(), 1);

        const pendingFiber = yield* service
          .agentMouse("agent-1", { action: "click", x: 640, y: 360, delayMs: 250 })
          .pipe(Effect.forkChild);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.strictEqual(env.mouseCalls.length, 1);
        assert.isUndefined(pendingFiber.pollUnsafe());

        yield* TestClock.adjust("250 millis");
        const result = yield* Fiber.join(pendingFiber);
        assert.isUndefined(result.screenshot);
        assert.isUndefined(result.note);
        assert.strictEqual(env.getCaptureCount(), 1);
      }).pipe(Effect.provide(env.serviceLayer));
    }),
  );
});

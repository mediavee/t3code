import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  BotDocumentPath,
  BotId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ForkHubDatabase from "../forkHub/ForkHubDatabase.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  readBotIdForThread,
  readBotRuntimeContext,
  readProtectedBotMainThreadIds,
} from "./botRuntimeRead.ts";
import * as BotService from "./BotService.ts";

function makeTestLayer(options?: { readonly fetchImpl?: typeof fetch }) {
  const launchedThreads = new Map<string, { id: ThreadId; projectId: ProjectId; title: string }>();
  const sentMessages: Array<{
    threadId: ThreadId;
    projectId: ProjectId;
    text: string;
    createdBy: string;
  }> = [];

  const mockThreadLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) =>
      Effect.sync(() => {
        const threadId = input.threadId ?? ThreadId.make(`launched-${launchedThreads.size + 1}`);
        launchedThreads.set(threadId, {
          id: threadId,
          projectId: input.projectId,
          title: input.title,
        });
        return {
          threadId,
          created: true,
        } as never;
      }),
  });

  const mockThreadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.sync(() => {
        const found = launchedThreads.get(threadId);
        if (!found) return null;
        return {
          id: found.id,
          projectId: found.projectId,
          title: found.title,
          deletedAt: null,
        } as never;
      }),
    sendToThread: (input) =>
      Effect.sync(() => {
        sentMessages.push({
          threadId: input.threadId,
          projectId: input.projectId,
          text: input.text,
          createdBy: input.createdBy,
        });
        return undefined as never;
      }),
  });

  const mockProjectionStore = Layer.mock(ProjectionStore.ProjectionStoreV2)({});

  const mockProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }],
      } as never,
    ]),
  });

  const baseLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-test-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );

  const secretsLayer = ServerSecretStore.layer.pipe(Layer.provideMerge(baseLayer));
  const forkHubLayer = ForkHubDatabase.layerMemory.pipe(Layer.provideMerge(secretsLayer));

  const layer = Layer.effect(
    BotService.BotService,
    BotService.make(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : undefined),
  ).pipe(
    Layer.provideMerge(forkHubLayer),
    Layer.provide(
      Layer.mergeAll(
        mockThreadLaunch,
        mockThreadManagement,
        mockProjectionStore,
        mockProviderRegistry,
      ),
    ),
  );

  return {
    layer,
    launchedThreads,
    sentMessages,
  };
}

describe("BotService & ForkHubDatabase", () => {
  const homeProjectId = ProjectId.make("proj-alpha");

  it.effect(
    "creates bots from templates, enforces unique handles, and supports layered memory + FTS5 + 1-click revert",
    () => {
      const env = makeTestLayer();
      return Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const created = yield* bots.create({
          handle: "pr-reviewer",
          name: "PR Reviewer",
          homeProjectId,
          templateId: "pr-reviewer",
        });

        expect(created.handle).toBe("pr-reviewer");
        expect(created.memoryProvider).toEqual({ kind: "builtin" });

        // Duplicate handle must fail cleanly with BotHandleConflictError.
        const dup = yield* bots
          .create({ handle: "pr-reviewer", name: "Dup", homeProjectId })
          .pipe(Effect.flip);
        expect(dup._tag).toBe("BotHandleConflictError");

        const docs = yield* bots.listDocuments(created.id);
        expect(docs.map((doc) => doc.path)).toEqual([
          "SOUL.md",
          "MEMORY.md",
          "playbooks/triage-open-prs.md",
        ]);

        // Agents cannot overwrite owner-authored SOUL.md.
        const soulAgentErr = yield* bots
          .writeDocument(
            {
              botId: created.id,
              path: "SOUL.md" as BotDocumentPath,
              content: "hijacked",
            },
            "agent",
          )
          .pipe(Effect.flip);
        expect(soulAgentErr._tag).toBe("BotValidationError");

        // Agent writes a topic note, updates it, then user reverts it in 1 click.
        const v1 = yield* bots.writeDocument(
          {
            botId: created.id,
            path: "memory/conventions.md" as BotDocumentPath,
            content: "# Conventions\n\nAlways isolate fork tables in fork-hub.sqlite.",
          },
          "agent",
        );
        expect(v1.revision).toBe(1);
        expect(v1.hasPreviousContent).toBe(false);

        const v2 = yield* bots.writeDocument(
          {
            botId: created.id,
            path: "memory/conventions.md" as BotDocumentPath,
            content: "# Conventions\n\nOops overwritten note.",
            expectedRevision: 1,
          },
          "agent",
        );
        expect(v2.revision).toBe(2);
        expect(v2.hasPreviousContent).toBe(true);

        // Optimistic concurrency conflict check.
        const conflict = yield* bots
          .writeDocument(
            {
              botId: created.id,
              path: "memory/conventions.md" as BotDocumentPath,
              content: "stale write",
              expectedRevision: 1,
            },
            "user",
          )
          .pipe(Effect.flip);
        expect(conflict._tag).toBe("BotDocumentConflictError");

        const reverted = yield* bots.revertDocument({
          botId: created.id,
          path: "memory/conventions.md" as BotDocumentPath,
        });
        expect(reverted.content).toContain("fork-hub.sqlite");
        expect(reverted.updatedBy).toBe("user");

        // FTS5 search finds the restored content.
        const hits = yield* bots.searchMemory({ botId: created.id, query: "fork-hub" });
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0]?.path).toBe("memory/conventions.md");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "supports Hindsight memory provider with secret storage and graceful fallback to builtin",
    () => {
      const calls: Array<{ url: string; auth: string | null }> = [];
      let failRemote = false;
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        calls.push({ url, auth: headers.get("authorization") });
        if (failRemote) {
          return new Response("unavailable", { status: 503 });
        }
        if (url.endsWith("/memories/recall")) {
          return new Response(
            JSON.stringify({
              results: [{ text: "Remote hindsight recall hit about deployments", score: 0.94 }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const env = makeTestLayer({ fetchImpl: fakeFetch });
      return Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const created = yield* bots.create({
          handle: "ops",
          name: "Infra Ops",
          homeProjectId,
          memoryProvider: {
            kind: "hindsight",
            baseUrl: "http://hindsight.local:8888",
            bankId: "ops-bank",
          },
          hindsightApiKey: "hs_secret_123",
        });
        expect(created.hasHindsightApiKey).toBe(true);

        // Retain syncs to both SQLite and Hindsight with Bearer token.
        yield* bots.writeDocument(
          {
            botId: created.id,
            path: "memory/deployments.md" as BotDocumentPath,
            content: "# Deployments\n\nAlways verify macmini before MacBook.",
          },
          "agent",
        );
        expect(
          calls.some(
            (call) => call.url.endsWith("/memories") && call.auth === "Bearer hs_secret_123",
          ),
        ).toBe(true);

        const hits = yield* bots.searchMemory({ botId: created.id, query: "deployments" });
        expect(hits.some((hit) => hit.source === "hindsight")).toBe(true);

        // When Hindsight goes down, recall falls back gracefully to builtin FTS5.
        failRemote = true;
        const fallbackHits = yield* bots.searchMemory({ botId: created.id, query: "macmini" });
        expect(
          fallbackHits.some(
            (hit) => hit.source === "builtin" && hit.path === "memory/deployments.md",
          ),
        ).toBe(true);

        // Deleting the bot removes its stored Hindsight API key.
        yield* bots.delete(created.id);
        const storedKey = yield* secrets.get(`fork-bot-hindsight-key-${created.id}`);
        expect(Option.isNone(storedKey)).toBe(true);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "enforces crash-safe main thread, auto-archive protection, archive blocking, and daily run cap",
    () => {
      const env = makeTestLayer();
      return Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const db = yield* ForkHubDatabase.ForkHubDatabase;
        const created = yield* bots.create({
          handle: "guardian",
          name: "CI Guardian",
          homeProjectId,
          templateId: "ci-guardian",
          maxRunsPerDay: 2,
        });

        // Ensure main thread is idempotent.
        const first = yield* bots.ensureMainThread(created.id);
        expect(first.created).toBe(true);
        const second = yield* bots.ensureMainThread(created.id);
        expect(second.created).toBe(false);
        expect(second.threadId).toBe(first.threadId);

        // Thread ownership + runtime context + auto-archive protection.
        expect(yield* readBotIdForThread(db, first.threadId)).toBe(created.id);
        const runtimeCtx = yield* readBotRuntimeContext(db, first.threadId);
        expect(runtimeCtx).toContain("<bot_identity>");
        expect(runtimeCtx).toContain("<bot_memory_reference>");
        expect((yield* readProtectedBotMainThreadIds(db)).has(first.threadId)).toBe(true);

        // Create routine, then archive bot: enabled stays true, nextRunAt clears, manual run is blocked.
        const routine = yield* bots.upsertRoutine({
          botId: created.id,
          playbookPath: "playbooks/check-ci-failures.md" as BotDocumentPath,
          name: "Hourly CI check",
          schedule: { type: "interval", everyMs: 3_600_000 },
          enabled: true,
        });
        expect(routine.nextRunAt).not.toBeNull();

        yield* bots.setArchived({ botId: created.id, archived: true });
        expect((yield* readProtectedBotMainThreadIds(db)).has(first.threadId)).toBe(false);
        const routinesWhileArchived = yield* bots.listRoutines(created.id);
        expect(routinesWhileArchived[0]?.enabled).toBe(true);
        expect(routinesWhileArchived[0]?.nextRunAt).toBeNull();

        const blockedRun = yield* bots.runRoutineNow(routine.id).pipe(Effect.flip);
        expect(blockedRun._tag).toBe("BotArchivedError");

        // Restore bot -> nextRunAt recomputed, runs allowed up to maxRunsPerDay (2).
        yield* bots.setArchived({ botId: created.id, archived: false });
        const routinesRestored = yield* bots.listRoutines(created.id);
        expect(routinesRestored[0]?.nextRunAt).not.toBeNull();

        const run1 = yield* bots.runRoutineNow(routine.id);
        expect(run1.runsToday).toBe(1);
        const run2 = yield* bots.dispatchMessage({ botId: created.id, message: "Check CI now" });
        expect(run2.runsToday).toBe(2);

        // 3rd run hits daily cap!
        const capErr = yield* bots
          .dispatchMessage({ botId: created.id, message: "One too many" })
          .pipe(Effect.flip);
        expect(capErr._tag).toBe("BotDailyCapError");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("hides bot MCP tools outside bot threads and exposes them inside bot threads", () =>
    Effect.gen(function* () {
      const issuedAt = yield* Clock.currentTimeMillis;
      const ordinaryScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-1"),
        capabilities: new Set(),
        issuedAt,
        requestNamespace: "test",
        thread: {
          threadId: ThreadId.make("ordinary-thread"),
          providerSessionId: "sess-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
      };
      const ordinaryVisible = yield* Effect.sync(McpInvocationContext.hiddenOutsideBotThread).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, ordinaryScope),
      );
      expect(ordinaryVisible).toBe(false);

      const botVisible = yield* Effect.sync(McpInvocationContext.hiddenOutsideBotThread).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...ordinaryScope,
          botId: BotId.make("bot_123"),
        }),
      );
      expect(botVisible).toBe(true);

      const ordinaryCrossVisible = yield* Effect.sync(
        McpInvocationContext.hiddenOutsideBotOrPeerLink,
      ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, ordinaryScope));
      expect(ordinaryCrossVisible).toBe(false);

      const linkedCrossVisible = yield* Effect.sync(
        McpInvocationContext.hiddenOutsideBotOrPeerLink,
      ).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...ordinaryScope,
          thread: undefined,
          client: {
            sessionId: "peer-1",
            label: "dev2",
            access: "full-access",
            linked: true,
          },
        }),
      );
      expect(linkedCrossVisible).toBe(true);
    }),
  );

  it.effect(
    "preserves routine gate when omitted on update, removes on explicit null, and releases stale claims",
    () => {
      const env = makeTestLayer();
      return Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const db = yield* ForkHubDatabase.ForkHubDatabase;
        const created = yield* bots.create({
          handle: "gate-keeper",
          name: "Gate Keeper",
          homeProjectId,
          templateId: "ci-guardian",
        });

        const routine = yield* bots.upsertRoutine({
          botId: created.id,
          playbookPath: "playbooks/check-ci-failures.md" as BotDocumentPath,
          name: "Guarded check",
          schedule: { type: "interval", everyMs: 3_600_000 },
          gate: { command: "echo ok" },
          enabled: true,
        });
        expect(routine.gate?.command).toBe("echo ok");

        // Updating without `gate` must preserve the existing gate.
        const renamed = yield* bots.upsertRoutine({
          id: routine.id,
          botId: created.id,
          playbookPath: routine.playbookPath,
          name: "Guarded check renamed",
          schedule: routine.schedule,
          enabled: true,
        });
        expect(renamed.gate?.command).toBe("echo ok");

        // Passing `gate: null` explicitly removes it.
        const cleared = yield* bots.upsertRoutine({
          id: routine.id,
          botId: created.id,
          playbookPath: routine.playbookPath,
          name: "Guarded check cleared",
          schedule: routine.schedule,
          gate: null,
          enabled: true,
        });
        expect(cleared.gate).toBeUndefined();

        // Simulate an orphaned crash claim and verify startup recovery clears it.
        yield* db.sql`UPDATE bot_routines SET claimed_due_at = ${"2026-12-08T00:00:00.000Z"} WHERE id = ${routine.id}`;
        yield* bots.releaseStaleRoutineClaims();
        const rows = yield* db.sql<{ claimed_due_at: string | null }>`
          SELECT claimed_due_at FROM bot_routines WHERE id = ${routine.id}
        `;
        expect(rows[0]?.claimed_due_at).toBeNull();

        // Dispatching as an agent stamps createdBy="agent" and resolves the main thread's actual projectId.
        const secondProjectId = ProjectId.make("project-second");
        yield* bots.ensureMainThread(created.id);
        yield* bots.update({
          botId: created.id,
          homeProjectId: secondProjectId,
        });
        yield* bots.dispatchMessage({ botId: created.id, message: "Handoff from peer" }, "agent");
        const lastSent = env.sentMessages.at(-1);
        expect(lastSent?.createdBy).toBe("agent");
        expect(lastSent?.projectId).toBe(homeProjectId);
      }).pipe(Effect.provide(env.layer));
    },
  );
});

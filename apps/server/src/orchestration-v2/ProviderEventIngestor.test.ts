import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { AgentScope } from "@t3tools/shared/AgentScope";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as KnownSecrets from "../secrets/KnownSecrets.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const FAKE_SECRET = "fake-secret-0000";

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
    // One instance, so a value remembered in a test is the one the ingestor masks.
    Layer.provideMerge(KnownSecrets.layerTest([FAKE_SECRET])),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor OOM kills", () => {
  it.effect.each([
    [null, "Killed: out of memory."],
    [8, "Killed: out of memory under the 8 GiB per-agent memory ceiling."],
  ] as const)(
    "names the memory ceiling an OOM-killed run ran under (%s GiB)",
    ([ceiling, message]) =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const driver = ProviderDriverKind.make("acp");
        const stored = yield* ingestor.ingestNormalized({
          providerSessionId: yield* idAllocator.allocate.providerSession({
            providerInstanceId: instanceId,
            threadId,
          }),
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "turn.terminal",
            driver,
            providerThreadId: idAllocator.derive.providerThread({ driver, nativeThreadId: "oom" }),
            providerTurnId: idAllocator.derive.providerTurn({ driver, nativeTurnId: "oom" }),
            runOrdinal: 1,
            failureItemOrdinal: 1,
            status: "failed",
            failure: makeProviderFailure({ message: "Process exited with signal SIGKILL." }),
            threadDisposition: "reusable",
          },
        });
        const event = stored[0]?.event;
        assert.deepEqual(
          event?.type === "turn-item.updated" && event.payload.type === "error"
            ? [event.payload.failure.message, event.payload.failure.code]
            : undefined,
          [message, "oom_kill"],
        );
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          oomKilled: () => Effect.succeed({ memoryMaxGiB: ceiling }),
        }),
      ),
  );
});

describe("ProviderEventIngestor secret masking", () => {
  it.effect("stores and serves tool output of every kind with known secrets masked", () =>
    Effect.gen(function* () {
      yield* createThread;
      const now = yield* DateTime.now;
      const eventStore = yield* EventStore.EventStoreV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const knownSecrets = yield* KnownSecrets.KnownSecrets;
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: instanceId,
        threadId,
      });
      // Answered through request_secret after the server started.
      const answered = "fake-answer-1111";
      yield* knownSecrets.remember([answered]);
      const base = {
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      } as const;
      const command: OrchestrationV2TurnItem = {
        ...base,
        id: TurnItemId.make("turn-item:cat-env"),
        ordinal: 1,
        title: "cat .env",
        type: "command_execution",
        input: "cat .env",
        output: `TOKEN=${FAKE_SECRET}\nANSWER=${answered}\nDB=mysql://app:fake-db-pass@db/app\n`,
      };
      const tool: OrchestrationV2TurnItem = {
        ...base,
        id: TurnItemId.make("turn-item:read-config"),
        ordinal: 2,
        title: "Read",
        type: "dynamic_tool",
        toolName: "Read",
        input: {},
        output: { content: [{ type: "text", text: `api_key: ${FAKE_SECRET}` }] },
      };
      const fileSearch: OrchestrationV2TurnItem = {
        ...base,
        id: TurnItemId.make("turn-item:grep-token"),
        ordinal: 3,
        title: "Grep",
        type: "file_search",
        pattern: "TOKEN",
        results: [{ fileName: ".env", line: 1, preview: `TOKEN=${FAKE_SECRET}` }],
      };
      const webSearch: OrchestrationV2TurnItem = {
        ...base,
        id: TurnItemId.make("turn-item:web-token"),
        ordinal: 4,
        title: "Web search",
        type: "web_search",
        patterns: [`why does ${FAKE_SECRET} fail`],
        results: [
          {
            title: "Result",
            url: `https://example.com/?q=${FAKE_SECRET}`,
            snippet: `the key ${FAKE_SECRET} expired`,
          },
        ],
      };
      const fileChange: OrchestrationV2TurnItem = {
        ...base,
        id: TurnItemId.make("turn-item:edit-env"),
        ordinal: 5,
        title: "Edit .env",
        type: "file_change",
        fileName: ".env",
        diffStr: `-TOKEN=old\n+TOKEN=${FAKE_SECRET}\n`,
        oldStr: "TOKEN=old",
        newStr: `TOKEN=${FAKE_SECRET}`,
      };

      for (const turnItem of [command, tool, fileSearch, webSearch, fileChange]) {
        yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: instanceId,
          threadId,
          event: { type: "turn_item.updated", driver: ProviderDriverKind.make("acp"), turnItem },
        });
      }

      const storedEvents = yield* eventStore
        .read({ threadId, eventType: "turn-item.updated" })
        .pipe(Stream.runCollect);
      const storedJson = JSON.stringify(Array.from(storedEvents, (stored) => stored.event));
      for (const secret of [FAKE_SECRET, answered, "fake-db-pass"]) {
        assert.equal(storedJson.includes(secret), false);
      }
      const readCommand = yield* projectionStore.getTurnItem({
        threadId,
        itemId: command.id,
      });
      const readTool = yield* projectionStore.getTurnItem({
        threadId,
        itemId: tool.id,
      });
      assert.equal(
        readCommand?.type === "command_execution" ? readCommand.output : null,
        "TOKEN=[redacted]\nANSWER=[redacted]\nDB=mysql://app:[redacted]@db/app\n",
      );
      assert.deepEqual(readTool?.type === "dynamic_tool" ? readTool.output : null, {
        content: [{ type: "text", text: "api_key: [redacted]" }],
      });
      const read = (itemId: TurnItemId) => projectionStore.getTurnItem({ threadId, itemId });
      const readFileSearch = yield* read(fileSearch.id);
      assert.deepEqual(readFileSearch?.type === "file_search" ? readFileSearch.results : null, [
        { fileName: ".env", line: 1, preview: "TOKEN=[redacted]" },
      ]);
      const readWebSearch = yield* read(webSearch.id);
      assert.deepEqual(
        readWebSearch?.type === "web_search"
          ? { patterns: readWebSearch.patterns, results: readWebSearch.results }
          : null,
        {
          patterns: ["why does [redacted] fail"],
          results: [
            {
              title: "Result",
              url: "https://example.com/?q=[redacted]",
              snippet: "the key [redacted] expired",
            },
          ],
        },
      );
      const readFileChange = yield* read(fileChange.id);
      assert.deepEqual(
        readFileChange?.type === "file_change"
          ? [readFileChange.diffStr, readFileChange.oldStr, readFileChange.newStr]
          : null,
        ["-TOKEN=old\n+TOKEN=[redacted]\n", "TOKEN=old", "TOKEN=[redacted]"],
      );
    }).pipe(Effect.provide(layer)),
  );
});

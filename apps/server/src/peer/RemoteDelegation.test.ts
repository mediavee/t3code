import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthStandardClientScopes,
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2Run,
  type OrchestratorMcpThreadReadInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type Project,
  type RepositoryIdentity,
  RunId,
  RuntimeRequestId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { DELEGATED_CHILD_COMMAND_HOLD_MS } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as HandoffTestkit from "./handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as DelegatedTaskQuestionReactor from "../orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as KnownSecrets from "../secrets/KnownSecrets.ts";

const FAKE_SECRET = "fake-secret-0000";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkParentDone: true,
  linkWorktreeBase: true,
});
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of a run queued there behind the later one; once set, the thread settles on it. */
  readonly queuedReply: Ref.Ref<string | null>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** The launch reports no run while the thread there runs one, as an older peer does. */
  readonly launchedRunless: Ref.Ref<boolean>;
  /** Completed once a wait there starts. */
  readonly waitStarted: Deferred.Deferred<void>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
  /** The checkout the launch there asked for. */
  readonly launchedIn: Ref.Ref<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"] | null>;
  /** Each worktree base the box checked, which fetches it there. */
  readonly baseChecks: Ref.Ref<ReadonlyArray<string>>;
  /** The thread's own checkout there, once its worktree is ready. */
  readonly worktree: Ref.Ref<{ readonly path: string; readonly branch: string } | null>;
  /** Each time the laptop told it its parent is done, with the parent it named. */
  readonly parentDone: Ref.Ref<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly parent: unknown }>
  >;
  readonly parentDoneOnce: Deferred.Deferred<void>;
  /** Runs as each parent-done request reaches it, before it reads the thread. */
  readonly onParentDone: Ref.Ref<Effect.Effect<void>>;
  /** Its pending questions and approvals; completing `requestsChanged` ends a wait for them. */
  readonly requests: Ref.Ref<ReadonlyArray<ThreadManagement.ThreadManagementPendingRequest>>;
  readonly requestsChanged: Ref.Ref<Deferred.Deferred<void>>;
  /** The providers there, beside its Claude. */
  readonly providers: Ref.Ref<ReadonlyArray<ServerProvider>>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    queuedReply: yield* Ref.make<string | null>(null),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    launchedRunless: yield* Ref.make(false),
    waitStarted: yield* Deferred.make<void>(),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
    launchedIn: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"] | null>(null),
    baseChecks: yield* Ref.make<ReadonlyArray<string>>([]),
    worktree: yield* Ref.make<{ readonly path: string; readonly branch: string } | null>(null),
    parentDone: yield* Ref.make<
      ReadonlyArray<{ readonly threadId: ThreadId; readonly parent: unknown }>
    >([]),
    parentDoneOnce: yield* Deferred.make<void>(),
    onParentDone: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    requests: yield* Ref.make<ReadonlyArray<ThreadManagement.ThreadManagementPendingRequest>>([]),
    requestsChanged: yield* Ref.make(yield* Deferred.make<void>()),
    providers: yield* Ref.make<ReadonlyArray<ServerProvider>>([]),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const serveBox = (thread: BoxThread) => {
  const { tools, threads, worktrees } = boxToolkitLayer(thread);
  return servePeer(box, tools, Layer.empty, threads, worktrees);
};

/** A base only the laptop has: the box never received the commit. */
const unpushedBase = "feature/only-on-the-laptop";

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread) => {
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      const worktree = yield* Ref.get(thread.worktree);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
        ...(worktree === null ? {} : { worktreePath: worktree.path, branch: worktree.branch }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: runless
              ? []
              : [
                  runOf(status),
                  ...(sent.length === 0
                    ? []
                    : [
                        {
                          ...runOf(laterEnded ? "completed" : "running"),
                          id: boxLaterRunId,
                          ordinal: 2,
                        },
                      ]),
                ],
            providerTurns: (model === null
              ? []
              : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
          };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        yield* Deferred.succeed(thread.waitStarted, undefined);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) return yield* Effect.never;
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // Settled, the thread's answer is the run queued behind it, once there is one.
          const queued =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.queuedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          return {
            threadId: input.threadId,
            run: {
              id: latest(boxLaterRunId),
              status: Option.isSome(laterDone) ? "completed" : "running",
            } as OrchestrationV2Run,
            timedOut: Option.isNone(laterDone),
            ...(queued
              ? {
                  resultRun: {
                    id: latest(boxQueuedRunId),
                    status: "completed",
                  } as OrchestrationV2Run,
                }
              : {}),
          };
        }
        // A waiter that asks hears when the requests there are no longer those it knows.
        const known = input.untilPendingRequestsChangeFrom;
        if (known !== undefined) {
          const changed = yield* Ref.get(thread.requestsChanged);
          const requests = yield* Ref.get(thread.requests);
          const fresh =
            requests.length !== known.length ||
            requests.some(({ request }) => !known.includes(request.id));
          const asked =
            fresh ||
            (yield* Deferred.await(thread.finished).pipe(
              Effect.as(false),
              Effect.raceFirst(Deferred.await(changed).pipe(Effect.as(true))),
            ));
          if (asked) {
            return {
              threadId: input.threadId,
              run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
              timedOut: true,
              pendingRequests: yield* Ref.get(thread.requests),
            };
          }
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: {
            id: later ? boxLaterRunId : runId,
            status: later ? "completed" : yield* Ref.get(thread.status),
          } as OrchestrationV2Run,
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const queued = yield* Ref.get(thread.queuedReply);
        const error = yield* Ref.get(thread.error);
        const laterError = yield* Ref.get(thread.laterError);
        const restart = yield* Ref.get(thread.restart);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: boxLaterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(queued === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:queued-reply"),
                    runId: boxQueuedRunId,
                    text: queued,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const matching = visible
          .filter((entry) => entry.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: id,
            item: {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              ...(type === "error"
                ? { type, failure: { message: text } }
                : {
                    type: "assistant_message" as const,
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  }),
            } as never,
          })),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({ type: "interrupt_requested", run: runOf("running") } as never),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                yield* Deferred.succeed(thread.stopStarted, undefined);
                yield* Deferred.await(thread.releaseStop);
              }),
            ),
            Effect.as({ sequence: 0, storedEvents: [] } as never),
          )
        : command.type === "thread.delegated-from.parent-done"
          ? Effect.gen(function* () {
              // As its orchestrator does, it takes only the parent the thread names.
              const from = yield* Ref.get(thread.delegatedFrom);
              if (
                from?.environmentId !== command.parent.environmentId ||
                from.threadId !== command.parent.threadId
              ) {
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Not this thread's parent.",
                });
              }
              yield* Ref.update(thread.parentDone, (seen) => [
                ...seen,
                { threadId: command.threadId, parent: command.parent },
              ]);
              yield* Deferred.succeed(thread.parentDoneOnce, undefined);
              return { sequence: 0, storedEvents: [] } as never;
            })
          : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as(
          (input.mode === "queue"
            ? { run: { id: boxQueuedRunId, status: "queued" }, delivery: "queued" }
            : { run: { id: boxLaterRunId, status: "running" }, delivery: "started" }) as never,
        ),
      ),
  } satisfies Partial<Threads>;
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
    getProjectThreadRecords: ((...args: Parameters<Threads["getProjectThreadRecords"]>) =>
      there(mocked.getProjectThreadRecords(args[0]), (real) =>
        real.getProjectThreadRecords(...args),
      )) as never,
    getThreadRecords: ((...args: Parameters<Threads["getThreadRecords"]>) =>
      there(mocked.getThreadRecords(args[0]), (real) => real.getThreadRecords(...args))) as never,
    getRunCount: (threadId) =>
      there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
    waitForThread: (input) =>
      there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
    getTimelinePage: (threadId, options) =>
      there(mocked.getTimelinePage(threadId, options), (real) =>
        real.getTimelinePage(threadId, options),
      ),
    getMessagesById: (threadId, ids) =>
      there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
    interruptThread: (input) =>
      there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
    dispatch: (command) =>
      there(mocked.dispatch(command), (real) =>
        recordStop(command.commandId, "thread.stop").pipe(
          Effect.when(Effect.succeed(command.type === "thread.stop")),
          Effect.andThen(real.dispatch(command)),
        ),
      ),
    stopDelegatedTasks: (input) =>
      there(mocked.stopDelegatedTasks(input), (real) =>
        recordStop(input.commandId, "delegated-tasks").pipe(
          Effect.andThen(real.stopDelegatedTasks(input)),
        ),
      ),
    sendToThread: (input) => there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Effect.zipWith(
        Ref.get(thread.runless),
        Ref.get(thread.launchedRunless),
        (a, b) => a || b,
      ).pipe(
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(Ref.set(thread.launchedIn, input.workspaceStrategy)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.as({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            } as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
    checkWorktreeBase: ({ projectId, workspaceStrategy: strategy }) =>
      strategy.type !== "worktree"
        ? Effect.void
        : Ref.update(thread.baseChecks, (seen) => [...seen, strategy.baseRef]).pipe(
            Effect.andThen(
              strategy.baseRef === unpushedBase
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchBaseRefError({
                      projectId,
                      projectTitle: "app",
                      workspaceRoot: "/srv/app",
                      baseRef: unpushedBase,
                    }),
                  )
                : Effect.void,
            ),
          ),
    isNonGitProject: () => Effect.succeed(false),
  });
  // Its project tracks origin, whose default branch is main.
  const layerBoxGit = Layer.mock(GitVcsDriver.GitVcsDriver)({
    resolvePrimaryRemoteName: () => Effect.succeed("origin"),
    resolveDefaultBranchName: () => Effect.succeed("main"),
    resolveCommit: ({ revision }) =>
      revision === "refs/remotes/origin/main"
        ? Effect.succeed({ commitSha: "a".repeat(40) })
        : Effect.die(`The box has no ${revision}`),
  });
  const layerBoxProjects = Layer.mock(ProjectService.ProjectService)({
    getById: (id) =>
      Effect.succeed(Option.fromNullishOr(boxProjects.find((project) => project.id === id))),
    // More than a page, so finding the project with this repository pages.
    listPage: ({ cursor, limit }) =>
      Effect.succeed({
        projects: boxProjects.slice(cursor, cursor + limit),
        nextCursor: cursor + limit < boxProjects.length ? cursor + limit : null,
      }),
  });
  const tools = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(
      Layer.merge(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Ref.get(thread.providers).pipe(Effect.map((more) => [boxClaude, ...more])),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([boxClaude.instanceId]),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
      ),
    ),
    Layer.provide(layerBoxProjects),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeServices.layer),
  );
  // Its link route reads threads as its tools do, and reports each request it gets.
  const layerRouteThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      return {
        ...threads,
        getThreadShell: (threadId: ThreadId) =>
          Ref.get(thread.onParentDone).pipe(
            Effect.flatten,
            Effect.andThen(threads.getThreadShell(threadId)),
          ),
      };
    }),
  ).pipe(Layer.provide(layerBoxThreads));
  return {
    tools,
    threads: layerRouteThreads,
    worktrees: Layer.mergeAll(layerBoxProjects, layerBoxLaunches, layerBoxGit),
  };
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const otherProject = ProjectId.make("project:other");
const laptopProject = ProjectId.make("project:laptop");

const codexProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [
    { slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null },
    { slug: "gpt-5.5", name: "gpt-5.5", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
} as ServerProvider;

/**
 * A launch here as ThreadLaunchService does it with a shared checkout: the real `thread.create`
 * with its first message, so the orchestrator decides what the new thread keeps.
 */
const layerLaunchHere = Layer.effect(
  ThreadLaunch.ThreadLaunchService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return ThreadLaunch.ThreadLaunchService.of({
      launch: (input: ThreadLaunch.ThreadLaunchInput) =>
        Effect.gen(function* () {
          const threadId = input.threadId!;
          yield* threads.assertProviderInstanceEnabled({
            projectId: input.projectId,
            commandId: input.commandId,
            instanceId: input.modelSelection.instanceId,
          });
          yield* threads.dispatch({
            type: "thread.create",
            commandId: input.commandId,
            threadId,
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: null,
            worktreePath: null,
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
            ...(input.localDelegation === undefined
              ? {}
              : { localDelegation: input.localDelegation }),
            createdBy: input.createdBy,
            creationSource: input.creationSource,
            ...(input.initialMessage === undefined
              ? {}
              : {
                  initialMessage: {
                    ...input.initialMessage,
                    messageId:
                      input.initialMessage.messageId ??
                      MessageId.make(`${input.commandId}:message`),
                    workspaceStrategy: input.workspaceStrategy,
                  },
                }),
          });
          const projection = yield* threads.getThreadRecords(threadId, ["runs"]);
          return { threadId, projection, resumed: false } as never;
        }).pipe(
          // As ThreadLaunchService: a project-disabled instance is the caller's error.
          Effect.catchIf(
            (error) => error._tag !== "ThreadManagementProviderInstanceDisabledError",
            Effect.die,
          ),
        ),
    } as never);
  }),
);

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      // One settings service, as in production, so project overrides reach every check.
      Layer.provideMerge(
        Layer.merge(
          layerOrchestrator,
          Layer.succeed(
            ServerSettings.ServerSettingsService,
            Context.get(linking, ServerSettings.ServerSettingsService),
          ),
        ),
      ),
    );
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              // A cold enrichment cache: the project itself reports no identity yet.
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/home/me/app",
                  repositoryIdentity: null,
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: (cwd) =>
                Effect.succeed(
                  cwd === "/home/me/app"
                    ? ({ canonicalKey: "github.com/acme/app" } as RepositoryIdentity)
                    : null,
                ),
            }),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerLaunchHere.pipe(Layer.provide(layerThreads))),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([codexProvider]),
          refreshInstance: () => Effect.succeed([codexProvider]),
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([instanceId]),
        }),
      ),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === otherProject
                ? Option.some({
                    id: otherProject,
                    title: "Other",
                    workspaceRoot: "/home/me/other",
                  } as never)
                : Option.none(),
            ),
        }),
      ),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provideMerge(KnownSecrets.layerTest([FAKE_SECRET])),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

/** The box's own real orchestration (its own in-memory SQLite), with no provider process. */
const makeBoxState = Effect.gen(function* () {
  const boxAdapter = {
    ...adapter,
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          ensureThread: () => Effect.die("unused"),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const layerDatabase = Layer.succeedContext(database);
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "remote-delegation-box" },
      ProviderAdapterRegistry.layerFromAdapters([boxAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ).pipe(
    Layer.provide(
      Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: () => Effect.void,
        take: Effect.never,
      }),
    ),
  );
  const state = yield* ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.fresh,
    Layer.build,
  );
  return {
    threads: Context.get(state, ThreadManagement.ThreadManagementService),
    orchestrator: Context.get(state, Orchestrator.OrchestratorV2),
    sink: Context.get(state, EventSink.EventSinkV2),
    sessions: Context.get(state, ProviderSessionManager.ProviderSessionManagerV2),
  };
});

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
  linkOrigin?: OrchestrationV2LinkOrigin,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: laptopProject,
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(linkOrigin === undefined ? {} : { linkOrigin }),
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (nativeFetch: typeof globalThis.fetch) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A command approval the box's thread waits on. */
const boxApproval = (name: string) => ({
  request: {
    id: RuntimeRequestId.make(`request:${name}`),
    nodeId: NodeId.make("node:box"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command" as const,
    status: "pending" as const,
    responseCapability: {
      type: "live" as const,
      providerSessionId: ProviderSessionId.make("session:box"),
    },
    createdAt: DateTime.makeUnsafe(0),
    resolvedAt: null,
  },
  prompt: "pnpm test --run",
  reason: "Runs the suite outside the sandbox.",
});

/** Sets what the box's thread waits on, ending a wait for its requests. */
const askOnBox = (thread: BoxThread, requests: ReadonlyArray<ReturnType<typeof boxApproval>>) =>
  Effect.gen(function* () {
    yield* Ref.set(thread.requests, requests);
    const changed = yield* Ref.getAndSet(thread.requestsChanged, yield* Deferred.make<void>());
    yield* Deferred.succeed(changed, undefined);
  });

/** Waits until the parent here has a wake run for the request in this state. */
const wakeRunIs = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  requestId: RuntimeRequestId,
  eventType: "run.created" | "run.updated",
  status: OrchestrationV2Run["status"],
) => {
  const messageId = DelegatedTaskQuestionReactor.parentWakeMessageId(parentThreadId, requestId);
  return laptopEnv.orchestrator
    .streamStoredEventsFrom({ threadId: parentThreadId, afterSequence: 0, eventType })
    .pipe(
      Stream.filter(
        (stored) =>
          (stored.event.type === "run.created" || stored.event.type === "run.updated") &&
          stored.event.payload.userMessageId === messageId &&
          stored.event.payload.status === status,
      ),
      Stream.runHead,
    );
};

it.effect("a task's approval on the box wakes the laptop's parent until it is answered there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      const approval = boxApproval("box-approval");
      const requestId = approval.request.id;
      const messageId = DelegatedTaskQuestionReactor.parentWakeMessageId(parentThreadId, requestId);
      yield* askOnBox(thread, [approval]);
      yield* wakeRunIs(a, requestId, "run.created", "queued");
      const wake = (yield* a.projections.getMessagesById(parentThreadId, [messageId])).get(
        messageId,
      );
      // It names the machine the thread runs on, which answering it there needs.
      expect(wake?.text).toContain(
        "blocked on a command approval: pnpm test --run. Reason: Runs the suite outside the sandbox.",
      );
      expect(wake?.text).toContain(
        `environmentId ${box.environmentId}, threadId ${delegated.remoteChild.threadId}, and requestId ${requestId}`,
      );
      expect(wake?.notification?.source).toEqual({
        kind: "delegated_task",
        taskIds: [delegated.taskId],
      });

      // Answered there before the parent got to it: its queued wake is dropped here.
      yield* askOnBox(thread, []);
      yield* wakeRunIs(a, requestId, "run.updated", "cancelled");

      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a box approval's queued wake is dropped after a restart, and when its run ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const beforeRestart = boxApproval("before-restart");
      // The laptop is woken, then goes away; the approval is answered there meanwhile.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* askOnBox(thread, [beforeRestart]);
          yield* wakeRunIs(before, beforeRestart.request.id, "run.created", "queued");
          return task;
        }),
      );
      yield* askOnBox(thread, []);

      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* wakeRunIs(after, beforeRestart.request.id, "run.updated", "cancelled");

      // Still pending when its run there ends, no answer can reach it.
      const atEnd = boxApproval("at-end");
      yield* askOnBox(thread, [atEnd]);
      yield* wakeRunIs(after, atEnd.request.id, "run.created", "queued");
      yield* Ref.set(thread.status, "failed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* wakeRunIs(after, atEnd.request.id, "run.updated", "cancelled");
      yield* taskResult(after, delegated.taskId);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task on the box reports the mode its provider there stepped down to", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      yield* Ref.set(thread.providers, [
        { ...codexProvider, supportedRuntimeModes: ["approval-required", "auto-accept-edits"] },
      ]);
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        runtimeModeSteppedDown: { asked: "full-access", applied: "auto-accept-edits" },
      });
      expect((yield* Ref.get(thread.launchedWith))?.runtimeMode).toBe("auto-accept-edits");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run", "a newer run owned by another provider"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "with the beta off here, a task already running there still ends, and no new one starts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refused = yield* a.call("delegate_task", {
          task: "Run the linter on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "lint-on-box",
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          PeerForwarding.linkedEnvironmentsOff.message,
        );
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
        boxClaude.instanceId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  ["that project's default branch, freshly fetched", undefined, "origin/main"],
  ["the base the caller names", "release/1.2", "release/1.2"],
] as const)(
  "a worktree task there starts in its own checkout from %s, and names it once ready",
  ([, baseRef, expectedBase]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "auto");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Fix the flaky test on the box.",
          target: { environmentId: box.environmentId },
          isolation: "worktree",
          ...(baseRef === undefined ? {} : { baseRef }),
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect(yield* Ref.get(thread.launchedIn)).toEqual({
          type: "worktree",
          baseRef: expectedBase,
          startFromOrigin: true,
        });
        const { taskId } = result.structuredContent as { taskId: NodeId };
        expect(result.structuredContent).not.toHaveProperty("worktree");

        const worktree = { path: "/srv/app/.t3/worktrees/fix-flaky", branch: "t3code/fix-flaky" };
        yield* Ref.set(thread.worktree, worktree);
        const status = yield* a.call("task_status", { taskId });
        expect(status.structuredContent).toMatchObject({ status: "running", worktree });

        // The checkout its result was read in stays with the finished task.
        yield* Ref.set(thread.reply, "Fixed on t3code/fix-flaky.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, taskId);
        yield* Ref.set(thread.worktree, null);
        const done = yield* a.call("task_status", { taskId });
        expect(done.structuredContent).toMatchObject({ status: "completed", worktree });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  [
    "a base only this checkout has",
    { isolation: "worktree", baseRef: unpushedBase },
    "push it, or omit baseRef",
  ],
  [
    "a box on a version without worktree isolation",
    { isolation: "worktree" },
    "does not support worktree isolation",
  ],
  ["a base without a checkout of its own", { baseRef: "main" }, "so it needs isolation"],
  // A worktree here starts from the parent's commit, so a base would be ignored.
  [
    "a base for a task here",
    { isolation: "worktree", baseRef: "main", target: { projectId: laptopProject } },
    "baseRef is for a task in another environment",
  ],
  // With the project named, nothing reaches the box before the base is asked for.
  [
    "a thread a link started, which may not use this environment's links",
    { isolation: "worktree", target: { environmentId: box.environmentId, projectId: boxProject } },
    "use this environment's links",
  ],
  [
    "a worktree there over a read-only link",
    { isolation: "worktree", target: { environmentId: box.environmentId, projectId: boxProject } },
    "A read-only link cannot start work in a new checkout here.",
  ],
  [
    "a worktree there while Linked environments is off here",
    { isolation: "worktree", target: { environmentId: box.environmentId, projectId: boxProject } },
    "Linked environments is off on this machine",
  ],
] as const)("refuses %s before launching anything", ([name, request, refusal]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(
        a.links,
        b,
        name === "a worktree there over a read-only link" ? "read-only" : "auto",
      );
      // Linked before the box could resolve a worktree base, as an older box still answers.
      if (name === "a box on a version without worktree isolation") {
        yield* Ref.set(
          b.descriptor,
          descriptorOf("environment-box", "Box", { linkParentDone: true }),
        );
      }
      const gatedHere =
        name === "a thread a link started, which may not use this environment's links" ||
        name === "a worktree there while Linked environments is off here";
      yield* seedParent(
        a,
        modelSelection,
        name === "a thread a link started, which may not use this environment's links"
          ? { sessionId: "session:fenced-link", label: "Fenced link" }
          : undefined,
      );
      if (name === "a worktree there while Linked environments is off here") {
        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      }
      const sentBefore = (yield* Ref.get(b.bearers)).length;

      const result = yield* a.call("delegate_task", {
        task: "Fix the flaky test on the box.",
        target: { environmentId: box.environmentId },
        ...request,
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(refusal);
      expect(yield* Ref.get(thread.launched)).toBeNull();
      if (gatedHere) {
        expect((yield* Ref.get(b.bearers)).length).toBe(sentBefore);
        expect(yield* Ref.get(thread.baseChecks)).toEqual([]);
      }
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result from there masks a secret this environment knows", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Check the deploy token.",
        target: { environmentId: box.environmentId },
        clientRequestId: "token-on-box",
      });
      const { taskId } = result.structuredContent as { taskId: NodeId };
      yield* Ref.set(thread.reply, `The token ${FAKE_SECRET} works.`);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.result).toBe("The token [redacted] works.");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([null, "Working before the provider failed."])(
  "reports the failed remote run's error instead of its earlier reply (%s)",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalSummary: error,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "ignores later-run errors and reads the failed run's full error (ownError=%s)",
  (ownError) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, null);
        const error = `Provider failed: ${"detail ".repeat(10_000)}end of error.`;
        if (ownError) yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.laterReply, "A later user run answered.");
        yield* Ref.set(thread.laterError, "Another run's provider error.");
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: ownError
            ? error
            : "(The thread in the linked environment ended without a reply.)",
        });
        expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - (read.afterPosition ?? 0);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("keeps a successful remote reply despite an error item in the run's activity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Recovered and completed the task.");
      yield* Ref.set(thread.error, "A recoverable tool error.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Recovered and completed the task.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the task's result is read still stops its thread there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run ends there, and while the follower reads its reply,
      // the parent here is stopped: more work may follow that run there.
      yield* Ref.set(thread.holdRead, true);
      yield* Ref.set(thread.reply, "Done there.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.readStarted);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-mid-read"),
      });
      yield* Deferred.succeed(thread.releaseRead, undefined);

      // The Stop's result stands, and the thread there is still stopped.
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stop the box refuses because the parent was lowered ends instead of retrying", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The parent is lowered below the full-access thread there, then stopped.
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower:laptop-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-lowered"),
      });

      // The box refuses that stop; the follower records it as settled and
      // stops, so nothing retries it, now or after a restart.
      const settled = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              stored.event.payload.remoteChild?.stoppedThere === true,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(settled)).toBe(true);
      expect(yield* Ref.get(thread.stops)).toEqual([]);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["a still-running wait", "a failed attempt"] as const)(
  "defects separated by %s do not add up to giving up",
  (between) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        const defect = Effect.die(new Error("A follow attempt hit a bug."));
        const script = [
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
          between === "a still-running wait"
            ? Effect.void
            : Effect.fail(
                new Orchestrator.OrchestratorProjectionError({ threadId: parentThreadId }),
              ),
          defect,
        ];
        // Past the script, the run there has ended, so the next attempt completes the task.
        const beforeFollow = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
          Effect.flatMap(
            (count) =>
              script[count] ??
              Ref.set(thread.reply, "All green.").pipe(
                Effect.andThen(Ref.set(thread.status, "completed")),
              ),
          ),
        );
        // Each wait there answers at once that its run is still running.
        yield* Deferred.succeed(thread.finished, undefined);
        const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Queue.take(retries.failed).pipe(
          Effect.andThen(Queue.offer(retries.retry, undefined)),
          Effect.forever,
          Effect.forkScoped,
        );

        const delegated = yield* delegateToBox(a);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All green.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("a follower that keeps hitting defects leaves a stop it owes owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      // Follow attempts hit a defect only once the task has its result.
      const broken = yield* Ref.make(false);
      const follower = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const beforeFollow = Ref.get(broken).pipe(
        Effect.flatMap((isBroken) =>
          isBroken
            ? Effect.withFiber((fiber) => Deferred.succeed(follower, fiber)).pipe(
                Effect.andThen(Effect.die(new Error("A follow attempt hit a bug."))),
              )
            : Effect.void,
        ),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* Ref.set(broken, true);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      // The Stop owes one stop there, which every attempt to send fails on.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-defective-follower"),
      });
      const owedAgain = a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.taskId &&
              (stored.event.payload.remoteChild?.stopCount ?? 0) > 1,
          ),
          Stream.runHead,
          Effect.flatMap((owed) =>
            Option.isSome(owed) ? Effect.succeed("owed another stop" as const) : Effect.never,
          ),
        );
      const ended = yield* Deferred.await(follower).pipe(
        Effect.flatMap(Fiber.await),
        Effect.as("follower ended" as const),
        Effect.raceFirst(owedAgain),
      );
      expect(ended).toBe("follower ended");
      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(subagents[0]).toMatchObject({
        status: "completed",
        result: "All green.",
        remoteChild: { stoppedThere: false, stopCount: 1 },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { order: "sent", queuedFirst: false },
  // Concurrent sends may be recorded here in the opposite order they run there.
  { order: "recorded out of order", queuedFirst: true },
])(
  "a follow-up there ends with its own reply, not one queued behind it ($order)",
  ({ queuedFirst }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const sendFollowUp = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        const sendQueued = a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const [first, second] = queuedFirst
          ? [sendQueued, sendFollowUp]
          : [sendFollowUp, sendQueued];
        const firstSent = yield* first;
        yield* TestClock.adjust("1 second");
        const secondSent = yield* second;
        const [followUp, queued] = queuedFirst ? [secondSent, firstSent] : [firstSent, secondSent];
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;
        expect((queued.structuredContent as { taskId?: NodeId }).taskId).toBeDefined();

        // The thread there settles on the queued run, after the follow-up's own run ended.
        yield* Ref.set(thread.laterReply, "The slow suite passes too.");
        yield* Ref.set(thread.queuedReply, "The flaky suite passes.");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    restarted: "follow-up",
    of: boxLaterRunId,
    laterReply: "Running the slow suite…",
    restartReply: "The slow suite passes too.",
    queuedReply: "The flaky suite passes.",
  },
  {
    restarted: "queued",
    of: boxQueuedRunId,
    laterReply: "The slow suite passes too.",
    restartReply: "The flaky suite passes.",
    queuedReply: "Running the flaky suite…",
  },
])(
  "a follow-up there ends with its own reply when the $restarted run is restarted",
  ({ of, laterReply, restartReply, queuedReply }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* a.remote.start();
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "All green.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);

        const followUp = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Now run the slow suite too.",
        });
        yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Then the flaky suite.",
          mode: "queue",
        });
        const followUpId = (followUp.structuredContent as { taskId: NodeId }).taskId;

        // The thread there settles on the queued run, after one of the two was restarted.
        yield* Ref.set(thread.laterReply, laterReply);
        yield* Ref.set(thread.queuedReply, queuedReply);
        yield* Ref.set(thread.restart, { of, reply: restartReply });
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* taskResult(a, followUpId)).toMatchObject({
          status: "completed",
          result: "The slow suite passes too.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a delayed Stop acknowledgement leaves a newer Stop owed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      yield* Ref.set(thread.holdFirstStop, true);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-first"),
      });
      yield* Deferred.await(thread.stopStarted);
      // Work starts after the first Stop landed there, but before its acknowledgement returns.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Run another check.",
      });
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:delayed-second"),
      });
      const pending = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      expect(
        pending.subagents.find((task) => task.id === delegated.taskId)?.remoteChild,
      ).toMatchObject({ stoppedThere: false, stopCount: 2 });
      yield* Deferred.succeed(thread.releaseStop, undefined);
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({
        status: "completed",
        result: "All green.",
      });
      // The follow-up the work became is stopped there too, as its own task.
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(3);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a Stop on a task that has its result reaches there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop records the Stop, then goes away before its follower sends it.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* taskResult(before, task.taskId);
          yield* before.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:laptop-parent-before-restart"),
          });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      const after = yield* makeLaptop(database, offers, linking);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
        { parentThreadId, taskId: delegated.taskId },
      ]);
      yield* after.remote.start();
      expect(yield* stoppedThere(after, delegated.taskId)).toMatchObject({ status: "completed" });
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["stop", "delete"] as const)(
  "a parent's %s while the box is unreachable still stops its task there",
  (change) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const a = yield* makeLaptop(database, offers).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        // The box sleeps as soon as the task is there, so its follower's first attempt fails.
        yield* Ref.set(
          thread.afterLaunch,
          Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
        );
        const delegated = yield* delegateToBox(a);
        yield* Queue.take(retries.failed);
        // The parent is stopped or deleted meanwhile, which queues the stop the effect worker runs.
        const commandId = CommandId.make(`command:${change}:laptop-parent-offline`);
        yield* a.orchestrator.dispatch({
          type: `thread.${change}`,
          commandId,
          threadId: parentThreadId,
        });
        const sql = Context.get(database, SqlClient.SqlClient);
        expect(
          yield* sql<{ readonly effect_type: string }>`
          SELECT effect_type FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId} AND effect_type = 'delegated-tasks.stop'
        `,
        ).toHaveLength(1);
        yield* a.threads.stopDelegatedTasks({ threadId: parentThreadId, commandId });
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

        // Once the box is back, the follower's next attempt stops the task there.
        yield* Ref.set(b.descriptor, box);
        yield* Queue.offer(retries.retry, undefined);
        yield* Deferred.await(thread.interruptedOnce);
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a parent deleted while the box is unreachable stops its task there after a restart",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        // The parent is deleted while the box sleeps, then the laptop restarts before it wakes.
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            const task = yield* delegateToBox(before);
            yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
            const commandId = CommandId.make("command:delete:laptop-parent-restart");
            yield* before.orchestrator.dispatch({
              type: "thread.delete",
              commandId,
              threadId: parentThreadId,
            });
            // What the deletion's delegated-tasks.stop effect runs.
            yield* before.threads.stopDelegatedTasks({ threadId: parentThreadId, commandId });
            expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "interrupted" });
            return task;
          }),
        );
        expect(yield* Ref.get(thread.interrupted)).toBe(0);

        yield* Ref.set(b.descriptor, box);
        const after = yield* makeLaptop(database, offers, linking);
        expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId: delegated.taskId },
        ]);
        yield* after.remote.start();
        yield* Deferred.await(thread.interruptedOnce);
        yield* stoppedThere(after, delegated.taskId, null);
        expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the laptop records that the task's thread there knows its parent is done. */
const parentDoneThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.parentDoneThere === true,
      ),
      Stream.runHead,
    );

/** Ends the laptop parent's own run, which settling it waits for. */
const endParentRun = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, round = "") =>
  Effect.gen(function* () {
    const run = (yield* laptopEnv.orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (candidate) => candidate.id === parentRunId,
    )!;
    const now = yield* DateTime.now;
    yield* laptopEnv.sink.write({
      commandId: CommandId.make(`command:end:laptop-parent-run${round}`),
      events: [
        {
          id: EventId.make(`event:end:laptop-parent-run${round}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
  });

const doneParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  change: "settle" | "archive" | "delete",
  round = "",
) =>
  laptopEnv.orchestrator.dispatch({
    type: `thread.${change}`,
    commandId: CommandId.make(`command:${change}:laptop-parent${round}`),
    threadId: parentThreadId,
  });

/** A task the box finished, whose follower here has nothing left to do. */
const finishedOnBox = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  thread: BoxThread,
) =>
  Effect.gen(function* () {
    const delegated = yield* delegateToBox(laptopEnv);
    yield* Ref.set(thread.status, "completed");
    yield* Deferred.succeed(thread.finished, undefined);
    yield* taskResult(laptopEnv, delegated.taskId);
    yield* endParentRun(laptopEnv);
    return delegated;
  });

it.effect.each(["settle", "archive", "delete"] as const)(
  "a parent here that is done (%s) tells its task's thread there",
  (change) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* a.remote.start();
        // Archive waits for the task, as for one delegated here; settle and delete do not.
        const delegated =
          change === "archive"
            ? yield* finishedOnBox(a, thread)
            : yield* delegateToBox(a).pipe(Effect.tap(() => endParentRun(a)));

        // The thread there learns its parent is done, even while the task still runs.
        yield* doneParent(a, change);
        yield* Deferred.await(thread.parentDoneOnce);
        expect(yield* Ref.get(thread.parentDone)).toEqual([
          {
            threadId: delegated.remoteChild.threadId,
            parent: { environmentId: laptop.environmentId, threadId: parentThreadId },
          },
        ]);
        yield* parentDoneThere(a, delegated.taskId);
        expect(yield* a.projections.getRemoteTasksOwedParentDone()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent settled while the box sleeps tells it once it answers, across a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const retries = yield* steppedRetries;
      const owed = [
        {
          parentThreadId,
          taskId: expect.any(String),
          environmentId: box.environmentId,
          threadId: expect.any(String),
        },
      ];
      // The parent settles while the box sleeps, then the laptop restarts.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking).pipe(
            Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
          );
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          yield* before.remote.start();
          const task = yield* finishedOnBox(before, thread);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* doneParent(before, "settle");
          yield* Queue.take(retries.failed);
          return task;
        }),
      );
      expect(yield* Ref.get(thread.parentDone)).toEqual([]);

      const after = yield* makeLaptop(database, offers, linking).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      expect(yield* after.projections.getRemoteTasksOwedParentDone()).toEqual(owed);
      yield* after.remote.start();
      // Still asleep after the restart: retried, and recorded only once it gets there.
      yield* Queue.take(retries.failed);
      expect(yield* after.projections.getRemoteTasksOwedParentDone()).toEqual(owed);
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.parentDoneOnce);
      yield* parentDoneThere(after, delegated.taskId);
      expect(yield* Ref.get(thread.parentDone)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a backlog owed to an unreachable box costs one probe per retry, then reaches it task by task",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const retries = yield* steppedRetries;
        const probed = Ref.get(b.probes);
        const taskIds = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers, linking).pipe(
              Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
            );
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            yield* before.remote.start();
            const delegated = yield* finishedOnBox(before, thread);
            // Two more finished tasks of the parent, whose threads the box no longer has.
            const task = (yield* before.orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((candidate) => candidate.id === delegated.taskId)!;
            const now = yield* DateTime.now;
            const gone = [1, 2].map((index) => NodeId.make(`${task.id}:gone-${index}`));
            yield* before.sink.write({
              commandId: CommandId.make("command:seed:tasks-gone-there"),
              events: gone.map((id, index) => ({
                id: EventId.make(`event:seed:task-gone-there:${index}`),
                type: "subagent.updated" as const,
                threadId: parentThreadId,
                ...(task.runId === null ? {} : { runId: task.runId }),
                nodeId: id,
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...task,
                  id,
                  remoteChild: {
                    ...task.remoteChild!,
                    threadId: ThreadId.make(`thread:box-gone-${index}`),
                  },
                },
              })),
            });
            yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
            const probes = yield* probed;
            yield* doneParent(before, "settle");
            yield* Queue.take(retries.failed);
            expect(yield* probed).toBe(probes + 1);
            return [delegated.taskId, ...gone];
          }),
        );

        // The backlog is all there at the next start, and still costs one probe per retry.
        const after = yield* makeLaptop(database, offers, linking).pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        expect(yield* after.projections.getRemoteTasksOwedParentDone()).toHaveLength(3);
        const probes = yield* probed;
        yield* after.remote.start();
        yield* Queue.take(retries.failed);
        expect(yield* probed).toBe(probes + 1);
        yield* Queue.offer(retries.retry, undefined);
        yield* Queue.take(retries.failed);
        expect(yield* probed).toBe(probes + 2);

        // Back, it gets one request at a time, each after the one before was recorded here.
        const owedAtEachRequest = yield* Ref.make<ReadonlyArray<number>>([]);
        yield* Ref.set(
          thread.onParentDone,
          after.projections.getRemoteTasksOwedParentDone().pipe(
            Effect.orDie,
            Effect.flatMap((owed) =>
              Ref.update(owedAtEachRequest, (seen) => [...seen, owed.length]),
            ),
          ),
        );
        yield* Ref.set(b.descriptor, box);
        yield* Queue.offer(retries.retry, undefined);
        for (const taskId of taskIds) yield* parentDoneThere(after, taskId);
        expect(yield* Ref.get(owedAtEachRequest)).toEqual([3, 2, 1]);
        // Only the thread it still has is marked; the ones gone there count as told.
        expect((yield* Ref.get(thread.parentDone)).map((seen) => seen.threadId)).toEqual([
          (yield* Ref.get(thread.launched))!,
        ]);
        expect(yield* after.projections.getRemoteTasksOwedParentDone()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("only the environment that delegated a task can tell it its parent is done", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* finishedOnBox(a, thread);
      const request = { threadId: delegated.remoteChild.threadId, parentThreadId };

      // Another environment linked to the box names the same parent thread: its link speaks for it.
      const desk = descriptorOf("environment-desk", "Desk");
      const deskLinks = Context.get(
        yield* layerLinkingEnvironment(desk).pipe(Layer.build),
        PeerLinks.PeerLinks,
      );
      yield* linkTo(deskLinks, b, "full-access");
      expect(yield* deskLinks.tellParentDone(box.environmentId, request)).toBe("refused");
      expect(yield* Ref.get(thread.parentDone)).toEqual([]);

      expect(yield* a.links.tellParentDone(box.environmentId, request)).toBe("marked");
      expect(yield* Ref.get(thread.parentDone)).toEqual([
        {
          threadId: request.threadId,
          parent: { environmentId: laptop.environmentId, threadId: parentThreadId },
        },
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent-done route takes only a link that may settle there, and renews only it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(yield* makeBoxThread);
      const links = Context.get(
        yield* layerLinkingEnvironment(laptop).pipe(Layer.build),
        PeerLinks.PeerLinks,
      );
      yield* linkTo(links, b, "full-access");
      const linked = (yield* links.resolve(box.environmentId)).token;
      const ask = (bearer: string, headers: Record<string, string> = {}) =>
        HttpClient.execute(
          HttpClientRequest.post(`${b.url}/api/peer-link/parent-done`).pipe(
            HttpClientRequest.setHeaders({ authorization: `Bearer ${bearer}`, ...headers }),
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({ threadId: "thread:box-unknown", parentThreadId }),
                "application/json",
              ),
            ),
          ),
        ).pipe(
          Effect.map((response) => response.status),
          Effect.provide(FetchHttpClient.layer),
        );
      const linkSession = (input: {
        readonly access: "full-access" | "read-only";
        readonly peerEnvironmentId?: string;
      }) =>
        b.auth.issueMcpClientSession({
          label: "T3 Code · Laptop",
          peerLink: true,
          client: { deviceType: "bot" },
          ...input,
        });
      // Paired before links named their environment, and a link lowered to read-only.
      const prePen = yield* linkSession({ access: "full-access" });
      const readOnly = yield* linkSession({
        access: "read-only",
        peerEnvironmentId: laptop.environmentId,
      });
      const linkedId = (yield* b.linkedSessions).find(
        (session) => ![prePen.sessionId, readOnly.sessionId].includes(session.sessionId),
      )!.sessionId;
      const expiries = b.auth
        .listSessions()
        .pipe(
          Effect.map((sessions) =>
            Object.fromEntries(
              sessions.map((session) => [
                session.sessionId,
                DateTime.toEpochMillis(session.expiresAt),
              ]),
            ),
          ),
        );
      // Renewing needs a day's step, so each refusal below would show if it renewed.
      yield* TestClock.adjust(Duration.days(2));
      const before = yield* expiries;

      expect(yield* ask(linked, { origin: "https://example.com" })).toBe(403);
      const owner = yield* b.auth.issueSession({ scopes: AuthStandardClientScopes });
      expect(yield* ask(owner.token)).toBe(401);
      const agent = yield* b.auth.issueMcpClientSession({
        label: "Outside agent",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      expect(yield* ask(agent.token)).toBe(401);
      expect(yield* ask(prePen.token)).toBe(401);
      expect(yield* ask(readOnly.token)).toBe(403);
      const refused = yield* expiries;
      for (const id of [linkedId, prePen.sessionId, readOnly.sessionId]) {
        expect(refused[id], id).toBe(before[id]);
      }

      expect(yield* ask(linked)).toBe(200);
      expect((yield* expiries)[linkedId]).toBe(
        before[linkedId]! + Duration.toMillis(Duration.days(2)),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "the worktree-base route takes only a link that may start work there, and renews only it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const links = Context.get(
          yield* layerLinkingEnvironment(laptop).pipe(Layer.build),
          PeerLinks.PeerLinks,
        );
        yield* linkTo(links, b, "full-access");
        const linked = (yield* links.resolve(box.environmentId)).token;
        const ask = (
          bearer: string,
          headers: Record<string, string> = {},
          baseRef: string = "release/1.2",
        ) =>
          HttpClient.execute(
            HttpClientRequest.post(`${b.url}/api/peer-link/worktree-base`).pipe(
              HttpClientRequest.setHeaders({ authorization: `Bearer ${bearer}`, ...headers }),
              HttpClientRequest.setBody(
                HttpBody.text(
                  JSON.stringify({ projectId: boxProject, baseRef }),
                  "application/json",
                ),
              ),
            ),
          ).pipe(
            Effect.flatMap((response) =>
              response.text.pipe(Effect.map((body) => ({ status: response.status, body }))),
            ),
            Effect.provide(FetchHttpClient.layer),
          );
        const readOnly = yield* b.auth.issueMcpClientSession({
          label: "T3 Code · Laptop",
          access: "read-only",
          peerLink: true,
          peerEnvironmentId: laptop.environmentId,
          client: { deviceType: "bot" },
        });
        const linkedId = (yield* b.linkedSessions).find(
          (session) => session.sessionId !== readOnly.sessionId,
        )!.sessionId;
        const expiries = b.auth
          .listSessions()
          .pipe(
            Effect.map((sessions) =>
              Object.fromEntries(
                sessions.map((session) => [
                  session.sessionId,
                  DateTime.toEpochMillis(session.expiresAt),
                ]),
              ),
            ),
          );
        // Renewing needs a day's step, so each refusal below would show if it renewed.
        yield* TestClock.adjust(Duration.days(2));
        const before = yield* expiries;

        expect((yield* ask(linked, { origin: "https://example.com" })).status).toBe(403);
        const owner = yield* b.auth.issueSession({ scopes: AuthStandardClientScopes });
        expect((yield* ask(owner.token)).status).toBe(401);
        const agent = yield* b.auth.issueMcpClientSession({
          label: "Outside agent",
          access: "full-access",
          peerLink: false,
          client: { deviceType: "bot" },
        });
        expect((yield* ask(agent.token)).status).toBe(401);
        // Resolving a base fetches it, which a read-only link may not make the box do.
        expect((yield* ask(readOnly.token)).status).toBe(403);
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        expect((yield* ask(linked)).status).toBe(403);
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        const refused = yield* expiries;
        for (const id of [linkedId, readOnly.sessionId]) {
          expect(refused[id], id).toBe(before[id]);
        }
        expect(yield* Ref.get(thread.baseChecks)).toEqual([]);

        expect(JSON.parse((yield* ask(linked)).body)).toEqual({
          outcome: "resolved",
          baseRef: "release/1.2",
          startFromOrigin: true,
        });
        expect((yield* expiries)[linkedId]).toBe(
          before[linkedId]! + Duration.toMillis(Duration.days(2)),
        );
        // The box's folders stay on the box.
        const missing = yield* ask(linked, {}, unpushedBase);
        expect(JSON.parse(missing.body)).toMatchObject({ outcome: "base_not_found" });
        expect(missing.body).not.toContain("/srv/app");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an expired link holds the parent's end until it is linked again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      // A link below full access, whose fence holds the work it started to its own session.
      yield* linkTo(a.links, b, "auto");
      yield* seedParent(a);
      yield* a.remote.start();
      const delegated = yield* finishedOnBox(a, thread);

      yield* TestClock.adjust(Duration.days(31));
      yield* doneParent(a, "settle");
      yield* Queue.take(retries.failed);
      expect(yield* Ref.get(thread.parentDone)).toEqual([]);
      expect(yield* a.projections.getRemoteTasksOwedParentDone()).toHaveLength(1);

      // Linked again with a new pairing code, under a new session there.
      yield* linkTo(a.links, b, "auto");
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.parentDoneOnce);
      yield* parentDoneThere(a, delegated.taskId);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent unsettled before the box hears of it tells it nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const passes = yield* Queue.unbounded<unknown>();
      const logger = Logger.make(({ message }) => {
        const [text, detail] = Array.isArray(message) ? message : [message];
        if (text === "remote-delegation.parent-done-told") Queue.offerUnsafe(passes, detail);
      });
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* a.remote
        .start()
        .pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(References.MinimumLogLevel, "Debug"),
        );
      yield* finishedOnBox(a, thread);
      yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
      yield* doneParent(a, "settle");
      yield* Queue.take(retries.failed);

      yield* a.orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("command:unsettle:laptop-parent"),
        threadId: parentThreadId,
        reason: "user",
      });
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      expect(yield* Queue.take(passes)).toEqual({
        environmentId: box.environmentId,
        owed: 0,
        told: 0,
      });
      expect(yield* Ref.get(thread.parentDone)).toEqual([]);
      expect(yield* a.projections.getRemoteTasksOwedParentDone()).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there has no run ends with its last reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // As a task recorded before its run was kept, whose thread there is idle.
      yield* Ref.set(thread.runless, true);
      yield* Ref.set(thread.reply, "Done before it was followed.");

      const delegated = yield* delegateToBox(a);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Done before it was followed.",
      });
      // One look, not a loop.
      expect(yield* Ref.get(thread.waitedFor)).toEqual([undefined]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a message to the parent does not settle a task there recorded without its run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Ref.set(thread.launchedRunless, true);

      const delegated = yield* delegateToBox(a);
      yield* Deferred.await(thread.waitStarted);
      // Arrives while the follower waits there on the thread's latest run.
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:owner-asks-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:owner-asks-parent"),
        text: "How is the suite going?",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      // Short of the follower's wait there: the task must still be open after it.
      yield* TestClock.adjust("10 seconds");
      const open = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === delegated.taskId,
      );
      expect(open?.result).toBeNull();
      yield* Ref.set(thread.reply, "Suite green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Suite green.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** `delegate_task` to another project here, as a task that reports back. */
const delegateHere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  projectId: string = otherProject,
) =>
  laptopEnv
    .call("delegate_task", {
      task: "Fix the other project's build.",
      target: { projectId },
      mode: "async",
      clientRequestId: "build-here",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: ThreadId | null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
        };
      }),
    );

/** Ends the task's own run here as its provider would, with `reply` as its last answer. */
const endChildRun = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  threadId: ThreadId,
  status: "completed" | "failed" | "cancelled",
  reply?: string,
) =>
  Effect.gen(function* () {
    const run = (yield* laptopEnv.orchestrator.getThreadProjection(threadId)).runs.toSorted(
      (left, right) => right.ordinal - left.ordinal,
    )[0]!;
    const now = yield* DateTime.now;
    yield* laptopEnv.sink.write({
      commandId: CommandId.make(`command:end:${run.id}`),
      events: [
        ...(reply === undefined
          ? []
          : [
              {
                id: EventId.make(`event:reply:${run.id}`),
                type: "message.updated" as const,
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:reply:${run.id}`),
                  threadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant" as const,
                  text: reply,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent" as const,
                  creationSource: "mcp" as const,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          id: EventId.make(`event:end:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status, startedAt: run.startedAt ?? now, completedAt: now },
        },
      ],
    });
  });

const wakes = (
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
) =>
  SubscriptionRef.changes(offers).pipe(
    Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
    Stream.runHead,
    Effect.andThen(SubscriptionRef.get(offers)),
    Effect.map((seen) => seen.filter((offer) => offer.threadId === parentThreadId)),
  );

it.effect("a task here holding on a command it left running completes when the hold runs out", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const delegated = yield* delegateHere(a);
      const childThreadId = delegated.remoteChild.threadId;
      const child = yield* a.orchestrator.getThreadProjection(childThreadId);
      const startedAt = yield* DateTime.now;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:child-dev-server"),
        events: [
          {
            id: EventId.make("event:seed:child-dev-server"),
            type: "provider-thread.updated",
            threadId: childThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: startedAt,
            payload: {
              id: ProviderThreadId.make("provider-thread:child"),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: childThreadId,
              ownerNodeId: child.runs[0]!.rootNodeId!,
              nativeThreadRef: { driver, nativeId: "native:child", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [
                { taskId: "dev-server", kind: "command", description: "vp run dev" },
              ],
              createdAt: startedAt,
              updatedAt: startedAt,
            },
          },
        ],
      });
      const result = yield* taskResult(a, delegated.taskId).pipe(Effect.forkScoped);
      yield* endChildRun(a, childThreadId, "completed", "The build is green.");
      yield* TestClock.adjust(Duration.millis(DELEGATED_CHILD_COMMAND_HOLD_MS + 5_000));
      // Past the follower's next wait timeout, so a wait that misses the bound ends later.
      yield* TestClock.adjust("10 minutes");
      const task = yield* Fiber.join(result);
      expect(task).toMatchObject({
        status: "completed",
        result: [
          "The build is green.",
          "",
          "Background commands still running, not awaited, when this result was sent:",
          "- dev-server: vp run dev",
        ].join("\n"),
      });
      expect(
        Duration.toMillis(DateTime.distance(startedAt, task!.completedAt!)),
      ).toBeLessThanOrEqual(DELEGATED_CHILD_COMMAND_HOLD_MS + 5_000);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task in another project here runs as its own thread that names its parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const delegated = yield* delegateHere(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: laptop.environmentId, label: "this environment" },
      });
      const child = yield* a.orchestrator.getThreadProjection(delegated.remoteChild.threadId);
      expect(child.thread).toMatchObject({
        projectId: otherProject,
        delegatedFrom: {
          environmentId: laptop.environmentId,
          threadId: parentThreadId,
          title: "Laptop parent",
        },
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateHere(a);
      expect(retried.taskId).toBe(delegated.taskId);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.subagents).toHaveLength(1);
      expect(parent.subagents[0]?.remoteChild).toMatchObject({
        environmentId: laptop.environmentId,
        threadId: delegated.remoteChild.threadId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  ["completed", "The build is green.", "completed", "The build is green."],
  ["failed", undefined, "failed", undefined],
  ["cancelled", undefined, "cancelled", undefined],
] as const)(
  "a task in another project here that ends %s wakes its parent once",
  ([ended, reply, status, result]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* seedParent(a);

        const delegated = yield* delegateHere(a);
        yield* endChildRun(a, delegated.remoteChild.threadId, ended, reply);
        const task = yield* taskResult(a, delegated.taskId);
        expect(task?.status).toBe(status);
        if (result !== undefined) expect(task?.result).toBe(result);
        const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        );
        expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
        expect(yield* wakes(offers)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  ["routes its role by the target project's table", undefined, "gpt-5.5"],
  ["keeps an explicit model over that table", "gpt-5.4", "gpt-5.4"],
] as const)("a task in another project here %s", ([, model, expected]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);
      yield* a.settings.updateSettings({
        projectSettingsOverrides: {
          [otherProject]: { agentRoleModels: { review: { instanceId, model: "gpt-5.5" } } },
        },
      });

      const result = yield* a.call("delegate_task", {
        task: "Review the other project's build.",
        role: "review",
        target: { projectId: otherProject, ...(model === undefined ? {} : { model }) },
        mode: "async",
        clientRequestId: "review-here",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { remoteChild } = result.structuredContent as { remoteChild: { threadId: ThreadId } };
      const child = yield* a.orchestrator.getThreadProjection(remoteChild.threadId);
      expect(child.thread.modelSelection).toMatchObject({ instanceId, model: expected });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task in the parent's own project still routes its role by that project's table", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);
      yield* a.settings.updateSettings({
        projectSettingsOverrides: {
          [laptopProject]: { agentRoleModels: { review: { instanceId, model: "gpt-5.5" } } },
          [otherProject]: { agentRoleModels: { review: { instanceId, model: "gpt-5.4" } } },
        },
      });

      const result = yield* a.call("delegate_task", {
        task: "Review this project's build.",
        role: "review",
        mode: "async",
        clientRequestId: "review-own",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.subagents[0]).toMatchObject({
        providerInstanceId: instanceId,
        model: "gpt-5.5",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a role row another project here cannot run names that project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);
      yield* a.settings.updateSettings({
        projectSettingsOverrides: {
          [otherProject]: {
            agentRoleModels: { review: { instanceId, model: "gpt-5.5" } },
            providerInstances: { [instanceId]: { enabled: false } },
          },
        },
      });

      const result = yield* a.call("delegate_task", {
        task: "Review the other project's build.",
        role: "review",
        target: { projectId: otherProject },
        mode: "async",
        clientRequestId: "review-gone",
      });
      expect(result.isError).toBe(true);
      const [content] = result.content as ReadonlyArray<{ readonly text: string }>;
      expect(JSON.parse(content!.text).message).toContain(
        'Project "Other" settings route role "review" to codex model gpt-5.5',
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task in another project here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const delegated = yield* delegateHere(a);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      yield* stoppedThere(a, delegated.taskId, null);
      const child = yield* a.orchestrator.getThreadProjection(delegated.remoteChild.threadId);
      expect(child.runs[0]?.status).toMatch(/^(stopping|cancelled|interrupted)$/);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancelling a task in another project here drops the turns agents queued on it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const delegated = yield* delegateHere(a);
      const child = delegated.remoteChild.threadId;
      const queue = (id: string, createdBy: "agent" | "user") =>
        a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:queue-${id}`),
          threadId: child,
          messageId: MessageId.make(`message:queue-${id}`),
          text: id,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(createdBy === "agent" ? { senderThreadId: parentThreadId } : {}),
          createdBy,
          creationSource: createdBy === "agent" ? "mcp" : "web",
        });
      yield* queue("agent", "agent");
      yield* queue("owner", "user");

      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
      const runs = (yield* a.orchestrator.getThreadProjection(child)).runs;
      const statusOf = (id: string) =>
        runs.find((run) => run.userMessageId === MessageId.make(`message:queue-${id}`))?.status;
      expect(statusOf("agent")).toBe("cancelled");
      expect(statusOf("owner")).toBe("queued");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a settled parent settles its task in another project here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);
      yield* a.remote.start();

      const delegated = yield* delegateHere(a);
      yield* endParentRun(a);
      yield* doneParent(a, "settle");
      yield* parentDoneThere(a, delegated.taskId);
      const child = yield* a.orchestrator.getThreadProjection(delegated.remoteChild.threadId);
      expect(child.thread.delegatedFrom?.parentDoneAt).not.toBeNull();
      expect(yield* a.projections.getRemoteTasksOwedParentDone()).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a task in another project here keeps its parent's link fence, and the parent reaches it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        const linkOrigin = { sessionId: "session:fenced-link", label: "Fenced link" };
        yield* seedParent(a, modelSelection, linkOrigin);

        const delegated = yield* delegateHere(a);
        const child = yield* a.orchestrator.getThreadProjection(delegated.remoteChild.threadId);
        expect(child.thread.linkOrigin).toEqual(linkOrigin);
        yield* endChildRun(a, delegated.remoteChild.threadId, "completed", "Done.");
        yield* taskResult(a, delegated.taskId);
        const sent = yield* a.call("t3_thread_send", {
          threadId: delegated.remoteChild.threadId,
          message: "One more thing.",
        });
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The parent here wakes for a new turn after it was done, as a user's message would wake it. */
const wakeParent = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("command:unsettle:laptop-parent"),
      threadId: parentThreadId,
      reason: "user",
    });
    const run = (yield* laptopEnv.orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (candidate) => candidate.id === parentRunId,
    )!;
    const now = yield* DateTime.now;
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:wake:laptop-parent-run"),
      events: [
        {
          id: EventId.make("event:wake:laptop-parent-run"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...run, status: "running", completedAt: null },
        },
      ],
    });
  });

const parentDoneAt = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  threadId: ThreadId,
) =>
  laptopEnv.orchestrator
    .getThreadProjection(threadId)
    .pipe(Effect.map((projection) => projection.thread.delegatedFrom?.parentDoneAt));

it.effect("a parent here that works with its done task again settles it again when done", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);
      yield* a.remote.start();

      const delegated = yield* delegateHere(a);
      const childId = delegated.remoteChild.threadId;
      yield* endChildRun(a, childId, "completed", "First pass done.");
      yield* taskResult(a, delegated.taskId);
      yield* endParentRun(a);
      yield* doneParent(a, "settle");
      yield* parentDoneThere(a, delegated.taskId);
      expect(yield* parentDoneAt(a, childId)).toBeDefined();

      // The parent works with its task again: the task is no longer one its parent is done with.
      yield* wakeParent(a);
      const sent = yield* a.call("t3_thread_send", {
        threadId: childId,
        message: "Now the second pass.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = (sent.structuredContent as { taskId?: NodeId }).taskId;
      expect(followUp).toBeDefined();
      expect(yield* parentDoneAt(a, childId)).toBeUndefined();

      // Done again, the parent tells it again.
      yield* endChildRun(a, childId, "completed", "Second pass done.");
      yield* taskResult(a, followUp!);
      yield* endParentRun(a, ":again");
      yield* doneParent(a, "settle", ":again");
      yield* parentDoneThere(a, followUp!);
      expect(yield* parentDoneAt(a, childId)).toBeDefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  ["no flag", {}, false],
  ["the server's flag", { localDelegation: true as const }, true],
] as const)(
  "a thread created here with a delegating parent and %s keeps it: %s",
  ([, flag, kept]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        const threadId = ThreadId.make("thread:claims-parent");
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:create:claims-parent"),
          threadId,
          projectId: otherProject,
          title: "Claims a parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          delegatedFrom: {
            environmentId: laptop.environmentId,
            threadId: parentThreadId,
            title: "Laptop parent",
          },
          ...flag,
        });
        const created = yield* a.orchestrator.getThreadProjection(threadId);
        expect(created.thread.delegatedFrom != null).toBe(kept);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task in this thread's project is still a subagent of it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run it here.",
        target: { projectId: "project:laptop" },
        mode: "async",
      });
      // The subagent path asks the parent's provider session, which this harness has none of.
      expect(JSON.stringify(result.content)).not.toContain("this environment");
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.subagents.every((task) => task.remoteChild == null)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancelling a queued follow-up task there cancels only its own run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const box_ = yield* makeBoxState;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });

      // The box's real orchestration takes over the thread, created as the launch recorded it.
      const remoteId = delegated.remoteChild.threadId;
      const launchedWith = (yield* Ref.get(thread.launchedWith))!;
      const linkOrigin = (yield* Ref.get(thread.linkOrigin))!;
      const delegatedFrom = (yield* Ref.get(thread.delegatedFrom))!;
      yield* box_.orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:box:create-task-thread"),
        threadId: remoteId,
        projectId: boxProject,
        title: "Run the full suite on the box.",
        modelSelection: launchedWith.modelSelection!,
        runtimeMode: launchedWith.runtimeMode!,
        interactionMode: launchedWith.interactionMode!,
        branch: null,
        worktreePath: null,
        linkOrigin: linkOrigin as never,
        delegatedFrom: delegatedFrom!,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* Ref.set(thread.real, box_.threads);

      type Sent = { taskId?: NodeId; runId: RunId; delivery: string };
      const busy = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteId,
        message: "Now run the slow suite too.",
      });
      expect(busy.isError, JSON.stringify(busy.content)).toBe(false);
      const busySent = busy.structuredContent as Sent;
      const queued = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteId,
        message: "Then the flaky suite.",
        mode: "queue",
      });
      expect(queued.isError, JSON.stringify(queued.content)).toBe(false);
      const queuedSent = queued.structuredContent as Sent;
      expect(busySent.delivery).toBe("started");
      expect(queuedSent.delivery).toBe("queued");

      const { subagents } = yield* a.threads.getThreadRecords(parentThreadId, ["subagents"]);
      const queuedTask = subagents.find((task) => task.id === queuedSent.taskId)!;
      expect(queuedTask.remoteChild).toMatchObject({ threadId: remoteId, runId: queuedSent.runId });

      const runsOf = (projection: { runs: ReadonlyArray<OrchestrationV2Run> }) =>
        projection.runs.map(({ id, status, queueHeld }) => ({ id, status, queueHeld }));
      const before = runsOf(yield* box_.orchestrator.getThreadProjection(remoteId));

      yield* a.call("task_cancel", { taskId: queuedTask.id });
      expect(yield* taskResult(a, queuedTask.id)).toMatchObject({ status: "cancelled" });

      // Only the task's own queued run ends there; the other turn and the queue are untouched.
      expect(runsOf(yield* box_.orchestrator.getThreadProjection(remoteId))).toEqual(
        before.map((run) => (run.id === queuedSent.runId ? { ...run, status: "cancelled" } : run)),
      );
      expect(yield* Ref.get(thread.stops)).toEqual([]);

      // Resuming the queue there cannot start the cancelled task's run.
      yield* box_.orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("command:box:resume"),
        threadId: remoteId,
      });
      const resumed = yield* box_.orchestrator.getThreadProjection(remoteId);
      expect(resumed.runs.find((run) => run.id === queuedSent.runId)?.status).toBe("cancelled");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("t3_fleet reads every child of the parent, here and there, in one call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const there = yield* delegateToBox(a);
      const here = yield* delegateHere(a);
      const hereId = here.remoteChild.threadId;
      // A subagent of the parent, finished: its own thread here, recorded on the parent's run.
      const subagentThreadId = ThreadId.make("thread:laptop-subagent");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:laptop-subagent"),
        threadId: subagentThreadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Read the logs",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      // A provider-native subagent: its thread runs nothing, its record carries its state.
      const nativeThreadId = ThreadId.make("thread:laptop-native");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:laptop-native"),
        threadId: nativeThreadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Scan the repo",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const hereRun = (yield* a.orchestrator.getThreadProjection(hereId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:fleet"),
        events: [
          {
            id: EventId.make("event:fleet:native"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            occurredAt: now,
            payload: {
              id: NodeId.make("node:laptop-native"),
              threadId: parentThreadId,
              runId: parentRunId,
              parentNodeId: parentRootNode,
              origin: "provider_native",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: nativeThreadId,
              nativeTaskRef: null,
              prompt: "Scan the repo.",
              progress: "Scanning src/",
              title: "Scan the repo",
              model: "gpt-5.4",
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:fleet:here-reply"),
            type: "message.updated",
            threadId: hereId,
            runId: hereRun.id,
            occurredAt: now,
            payload: {
              id: MessageId.make("message:fleet:here-reply"),
              threadId: hereId,
              runId: hereRun.id,
              nodeId: null,
              role: "assistant",
              text: "Building the other project before its tests.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "mcp",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:fleet:subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            occurredAt: now,
            payload: {
              id: NodeId.make("node:laptop-subagent"),
              threadId: parentThreadId,
              runId: parentRunId,
              parentNodeId: parentRootNode,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: subagentThreadId,
              nativeTaskRef: null,
              prompt: "Read the logs.",
              title: "Read the logs",
              model: "gpt-5.4",
              status: "completed",
              result: "The logs are clean.",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          // The task in the other project here asks an approval.
          {
            id: EventId.make("event:fleet:approval"),
            type: "runtime-request.updated",
            threadId: hereId,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make("request:fleet-approval"),
              nodeId: NodeId.make("node:fleet-approval"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      yield* a.orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("command:fleet:pull-request"),
        threadId: hereId,
        host: "github.com",
        repository: "acme/other",
        number: 7,
        url: "https://github.com/acme/other/pull/7",
        source: "agent",
      });

      const result = yield* a.call("t3_fleet", {});
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(result.structuredContent).toMatchObject({
        counts: { working: 2, waitingForChildren: 0, needsAnswer: 1, failed: 0, done: 1 },
        openPullRequestCount: 1,
        total: 4,
        children: [
          {
            taskId: here.taskId,
            threadId: hereId,
            environmentLabel: null,
            workState: "needs_answer",
            pendingQuestions: 0,
            pendingApprovals: 1,
            lastProgress: "Building the other project before its tests.",
            pullRequests: [{ url: "https://github.com/acme/other/pull/7", number: 7, state: null }],
          },
          {
            taskId: there.taskId,
            threadId: there.remoteChild.threadId,
            environmentLabel: "Box",
            model: "gpt-5.4",
            workState: "working",
            pendingQuestions: null,
            pendingApprovals: null,
            pullRequests: [],
          },
          {
            threadId: nativeThreadId,
            workState: "working",
            lastProgress: "Scanning src/",
          },
          {
            threadId: subagentThreadId,
            title: "Read the logs",
            environmentLabel: null,
            workState: "done",
            pendingApprovals: 0,
            lastProgress: "The logs are clean.",
          },
        ],
      });
      // A limit keeps the children that need the parent first.
      const limited = yield* a.call("t3_fleet", { limit: 1 });
      expect(limited.structuredContent).toMatchObject({
        total: 4,
        children: [{ taskId: here.taskId }],
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

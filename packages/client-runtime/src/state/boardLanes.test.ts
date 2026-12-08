import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import { deriveBoardLanes, pickNextNeedingYou, type BoardThreadSource } from "./boardLanes.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJECT_1 = ProjectId.make("proj-1");

function makeThread(id: string, overrides: Partial<BoardThreadSource> = {}): BoardThreadSource {
  return {
    ref: { environmentId: ENV_A, threadId: ThreadId.make(id) },
    projectId: PROJECT_1,
    title: `Thread ${id}`,
    updatedAt: "2026-12-07T10:00:00.000Z",
    createdAt: "2026-12-07T09:00:00.000Z",
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: "connected",
    remoteWorking: false,
    latestRun: null,
    lastVisitedAt: "2026-12-07T09:30:00.000Z",
    ...overrides,
  };
}

describe("deriveBoardLanes", () => {
  it("classifies threads into needs_you, working, and review with oldest-first attention order", () => {
    const approvalOld = makeThread("t-approval-old", {
      hasPendingApprovals: true,
      pendingRequestCreatedAt: "2026-12-07T08:00:00.000Z",
    });
    const inputNew = makeThread("t-input-new", {
      hasPendingUserInput: true,
      pendingRequestCreatedAt: "2026-12-07T09:00:00.000Z",
    });
    const failed = makeThread("t-failed", {
      runtime: { status: "failed", lastErrorClass: "unknown" } as BoardThreadSource["runtime"],
      latestRun: {
        status: "failed",
        completedAt: "2026-12-07T10:05:00.000Z",
      } as BoardThreadSource["latestRun"],
      updatedAt: "2026-12-07T10:05:00.000Z",
    });
    const working = makeThread("t-working", {
      runtime: { status: "running" } as BoardThreadSource["runtime"],
      queuedTurnCount: 2,
      updatedAt: "2026-12-07T10:10:00.000Z",
    });
    const reviewUnseen = makeThread("t-review-unseen", {
      latestRun: {
        status: "completed",
        completedAt: "2026-12-07T10:00:00.000Z",
      } as BoardThreadSource["latestRun"],
      lastVisitedAt: "2026-12-07T09:00:00.000Z",
    });
    const quietReady = makeThread("t-quiet-ready", {
      latestRun: {
        status: "completed",
        completedAt: "2026-12-07T08:00:00.000Z",
      } as BoardThreadSource["latestRun"],
      lastVisitedAt: "2026-12-07T09:00:00.000Z",
    });
    const settled = makeThread("t-settled", {
      settledOverride: "settled",
      latestRun: {
        status: "completed",
        completedAt: "2026-12-07T10:00:00.000Z",
      } as BoardThreadSource["latestRun"],
      lastVisitedAt: "2026-12-07T09:00:00.000Z",
    });

    const lanes = deriveBoardLanes({
      threads: [inputNew, failed, approvalOld, working, reviewUnseen, quietReady, settled],
    });

    expect(lanes.needsYou.map((entry) => entry.key)).toEqual([
      threadKey(approvalOld.ref),
      threadKey(inputNew.ref),
      threadKey(failed.ref),
    ]);
    expect(lanes.working.map((entry) => entry.key)).toEqual([threadKey(working.ref)]);
    expect(lanes.review.map((entry) => entry.key)).toEqual([threadKey(reviewUnseen.ref)]);
  });

  it("surfaces fleet-blocked parents and workflow questions/paused runs in needs_you", () => {
    const parentWithBlockedChild = makeThread("t-parent", {
      fleet: {
        running: 1,
        blocked: 2,
        failed: 0,
        done: 0,
        openPullRequests: 0,
        firstBlocked: { environmentId: ENV_B, threadId: ThreadId.make("child-1") },
      },
      updatedAt: "2026-12-07T08:30:00.000Z",
    });
    const question: WorkflowQuestion = {
      runId: "wf-1",
      name: "confirm-deploy",
      request: { title: "Deploy?" },
      askedAt: "2026-12-07T08:15:00.000Z",
      thread: null,
    };
    const runningWorkflow: WorkflowRun = {
      runId: "wf-2",
      workflow: "nightly-release",
      version: 1,
      title: "Nightly release",
      status: "running",
      detail: null,
      result: null,
      pauses: 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      startedAt: "2026-12-07T09:00:00.000Z",
      updatedAt: "2026-12-07T10:15:00.000Z",
      endedAt: null,
    };
    const pausedWorkflow: WorkflowRun = {
      ...runningWorkflow,
      runId: "wf-3",
      title: "Paused migration",
      status: "paused",
      detail: "Step timed out",
    };

    const lanes = deriveBoardLanes({
      threads: [parentWithBlockedChild],
      workflowQuestions: [{ environmentId: ENV_B, question }],
      workflowRuns: [
        { environmentId: ENV_B, run: runningWorkflow },
        { environmentId: ENV_B, run: pausedWorkflow },
      ],
    });

    expect(lanes.needsYou.map((entry) => entry.key)).toEqual([
      `workflow-question:${ENV_B}:wf-1:confirm-deploy`,
      threadKey(parentWithBlockedChild.ref),
      `workflow-run:${ENV_B}:wf-3`,
    ]);
    expect(lanes.working.map((entry) => entry.key)).toEqual([`workflow-run:${ENV_B}:wf-2`]);
  });

  it("cycles across needsYou entries with pickNextNeedingYou", () => {
    const first = makeThread("t-1", {
      hasPendingApprovals: true,
      pendingRequestCreatedAt: "2026-12-07T08:00:00.000Z",
    });
    const second = makeThread("t-2", {
      hasPendingApprovals: true,
      pendingRequestCreatedAt: "2026-12-07T09:00:00.000Z",
    });
    const lanes = deriveBoardLanes({ threads: [second, first] });

    expect(pickNextNeedingYou(lanes)?.key).toBe(threadKey(first.ref));
    expect(pickNextNeedingYou(lanes, threadKey(first.ref))?.key).toBe(threadKey(second.ref));
    expect(pickNextNeedingYou(lanes, threadKey(second.ref))?.key).toBe(threadKey(first.ref));
  });
});

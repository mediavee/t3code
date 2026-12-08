import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  WorkflowQuestion,
  WorkflowRun,
} from "@t3tools/contracts";

import { threadKey } from "./entities.ts";
import type { ThreadFleetRollup } from "./threadFleet.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "./threadStatus.ts";

export type BoardLane = "needs_you" | "working" | "review";

export type BoardNeedsYouReason =
  | "approval"
  | "input"
  | "request"
  | "failed"
  | "limited"
  | "fleet_blocked"
  | "fleet_failed";

export interface BoardThreadSource extends ThreadListRowStatusInput {
  readonly ref: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly updatedAt: string;
  readonly createdAt: string;
  readonly archivedAt: string | null;
  readonly settledOverride?: "settled" | "active" | null | undefined;
  readonly snoozed?: boolean | undefined;
  readonly queuedTurnCount?: number | undefined;
  readonly openPullRequestCount?: number | undefined;
  readonly fleet?: ThreadFleetRollup | null | undefined;
  readonly pendingRequestCreatedAt?: string | null | undefined;
  readonly isBot?: boolean | undefined;
  readonly botId?: string | undefined;
  readonly botName?: string | undefined;
  readonly botHandle?: string | undefined;
}

export interface BoardThreadEntry {
  readonly kind: "thread";
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly status: ThreadListStatus;
  readonly lane: BoardLane;
  readonly needsYouReason: BoardNeedsYouReason | null;
  readonly isError: boolean;
  readonly queuedTurnCount: number;
  readonly openPullRequestCount: number;
  readonly fleet: ThreadFleetRollup | null;
  readonly hasUnseenCompletion: boolean;
  readonly waitingSinceMs: number;
  readonly updatedAtMs: number;
  readonly isBot: boolean;
  readonly botId: string | null;
  readonly botName: string | null;
  readonly botHandle: string | null;
}

export interface BoardWorkflowEntry {
  readonly kind: "workflow";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly workflow: string;
  readonly title: string;
  readonly lane: "needs_you" | "working";
  readonly workflowState: "question" | "paused" | "running" | "waiting";
  readonly detail: string | null;
  readonly question: WorkflowQuestion | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly waitingSinceMs: number;
  readonly updatedAtMs: number;
}

export type BoardEntry = BoardThreadEntry | BoardWorkflowEntry;

export interface BoardLanes {
  readonly needsYou: ReadonlyArray<BoardEntry>;
  readonly working: ReadonlyArray<BoardEntry>;
  readonly review: ReadonlyArray<BoardThreadEntry>;
}

const parseMs = (iso: string | null | undefined, fallback = 0): number => {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? fallback : parsed;
};

export function classifyThreadForBoard(thread: BoardThreadSource): {
  readonly lane: BoardLane | null;
  readonly status: ThreadListStatus;
  readonly needsYouReason: BoardNeedsYouReason | null;
  readonly unseen: boolean;
} {
  const status = resolveThreadListRowStatus(thread);
  const unseen = hasUnseenCompletion(thread);
  const fleet = thread.fleet ?? null;

  // Archived or explicitly settled threads never linger on the board.
  if (thread.archivedAt !== null || thread.settledOverride === "settled") {
    return { lane: null, status, needsYouReason: null, unseen };
  }

  if (status === "approval") {
    return { lane: "needs_you", status, needsYouReason: "approval", unseen };
  }
  if (status === "input") {
    return { lane: "needs_you", status, needsYouReason: "input", unseen };
  }
  if (status === "request") {
    return { lane: "needs_you", status, needsYouReason: "request", unseen };
  }
  if (fleet !== null && fleet.blocked > 0) {
    return { lane: "needs_you", status, needsYouReason: "fleet_blocked", unseen };
  }

  // Snoozed threads stay off the board unless actively blocked on an approval or question.
  if (thread.snoozed) {
    return { lane: null, status, needsYouReason: null, unseen };
  }

  if (status === "failed") {
    return { lane: "needs_you", status, needsYouReason: "failed", unseen };
  }
  if (status === "limited") {
    return { lane: "needs_you", status, needsYouReason: "limited", unseen };
  }
  if (fleet !== null && fleet.failed > 0 && status !== "working" && status !== "preparing") {
    return { lane: "needs_you", status, needsYouReason: "fleet_failed", unseen };
  }

  if (
    status === "preparing" ||
    status === "working" ||
    status === "waiting" ||
    (fleet !== null && fleet.running > 0)
  ) {
    return { lane: "working", status, needsYouReason: null, unseen };
  }

  const openPrCount = thread.openPullRequestCount ?? fleet?.openPullRequests ?? 0;
  if (status === "ready" && (unseen || openPrCount > 0)) {
    return { lane: "review", status, needsYouReason: null, unseen };
  }

  return { lane: null, status, needsYouReason: null, unseen };
}

function needsYouUrgencyRank(entry: BoardEntry): number {
  if (entry.kind === "workflow") {
    return entry.workflowState === "question" ? 0 : 2;
  }
  switch (entry.needsYouReason) {
    case "approval":
    case "input":
    case "request":
    case "fleet_blocked":
      return 0;
    case "failed":
    case "limited":
    case "fleet_failed":
      return 1;
    default:
      return 2;
  }
}

export function deriveBoardLanes(input: {
  readonly threads: ReadonlyArray<BoardThreadSource>;
  readonly workflowRuns?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly run: WorkflowRun;
  }>;
  readonly workflowQuestions?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly question: WorkflowQuestion;
  }>;
}): BoardLanes {
  const needsYou: Array<BoardEntry> = [];
  const working: Array<BoardEntry> = [];
  const review: Array<BoardThreadEntry> = [];

  for (const thread of input.threads) {
    const classified = classifyThreadForBoard(thread);
    if (classified.lane === null) continue;
    const updatedAtMs = parseMs(thread.updatedAt, parseMs(thread.createdAt, 0));
    const waitingSinceMs = parseMs(thread.pendingRequestCreatedAt, updatedAtMs);
    const entry: BoardThreadEntry = {
      kind: "thread",
      key: threadKey(thread.ref),
      ref: thread.ref,
      projectId: thread.projectId,
      environmentId: thread.ref.environmentId,
      title: thread.title,
      status: classified.status,
      lane: classified.lane,
      needsYouReason: classified.needsYouReason,
      isError:
        classified.needsYouReason === "failed" ||
        classified.needsYouReason === "limited" ||
        classified.needsYouReason === "fleet_failed",
      queuedTurnCount: thread.queuedTurnCount ?? 0,
      openPullRequestCount: thread.openPullRequestCount ?? thread.fleet?.openPullRequests ?? 0,
      fleet: thread.fleet ?? null,
      hasUnseenCompletion: classified.unseen,
      waitingSinceMs,
      updatedAtMs,
      isBot: thread.isBot ?? false,
      botId: thread.botId ?? null,
      botName: thread.botName ?? null,
      botHandle: thread.botHandle ?? null,
    };
    if (classified.lane === "needs_you") {
      needsYou.push(entry);
    } else if (classified.lane === "working") {
      working.push(entry);
    } else {
      review.push(entry);
    }
  }

  const questionRunKeys = new Set<string>();
  const runsByKey = new Map<string, WorkflowRun>();
  for (const item of input.workflowRuns ?? []) {
    runsByKey.set(`${item.environmentId}:${item.run.runId}`, item.run);
  }

  for (const { environmentId, question } of input.workflowQuestions ?? []) {
    const runKey = `${environmentId}:${question.runId}`;
    questionRunKeys.add(runKey);
    const run = runsByKey.get(runKey);
    const askedAtMs = parseMs(question.askedAt, 0);
    const threadRef: ScopedThreadRef | null = question.thread
      ? {
          environmentId: (question.thread.environmentId ?? environmentId) as EnvironmentId,
          threadId: question.thread.threadId as ScopedThreadRef["threadId"],
        }
      : null;
    needsYou.push({
      kind: "workflow",
      key: `workflow-question:${environmentId}:${question.runId}:${question.name}`,
      environmentId,
      runId: question.runId,
      workflow: run?.workflow ?? "workflow",
      title: run?.title || question.name,
      lane: "needs_you",
      workflowState: "question",
      detail: run?.detail ?? null,
      question,
      threadRef,
      waitingSinceMs: askedAtMs,
      updatedAtMs: parseMs(run?.updatedAt, askedAtMs),
    });
  }

  for (const { environmentId, run } of input.workflowRuns ?? []) {
    const runKey = `${environmentId}:${run.runId}`;
    if (run.status === "paused") {
      if (questionRunKeys.has(runKey)) continue;
      const updatedAtMs = parseMs(run.updatedAt, parseMs(run.startedAt, 0));
      needsYou.push({
        kind: "workflow",
        key: `workflow-run:${runKey}`,
        environmentId,
        runId: run.runId,
        workflow: run.workflow,
        title: run.title || run.workflow,
        lane: "needs_you",
        workflowState: "paused",
        detail: run.detail,
        question: null,
        threadRef: null,
        waitingSinceMs: updatedAtMs,
        updatedAtMs,
      });
    } else if (run.status === "running" || run.status === "waiting") {
      if (questionRunKeys.has(runKey)) continue;
      const updatedAtMs = parseMs(run.updatedAt, parseMs(run.startedAt, 0));
      working.push({
        kind: "workflow",
        key: `workflow-run:${runKey}`,
        environmentId,
        runId: run.runId,
        workflow: run.workflow,
        title: run.title || run.workflow,
        lane: "working",
        workflowState: run.status,
        detail: run.detail,
        question: null,
        threadRef: null,
        waitingSinceMs: parseMs(run.startedAt, updatedAtMs),
        updatedAtMs,
      });
    }
  }

  // Needs you: actionable requests first, oldest waiting first so nothing starves.
  needsYou.sort((left, right) => {
    const rankDiff = needsYouUrgencyRank(left) - needsYouUrgencyRank(right);
    if (rankDiff !== 0) return rankDiff;
    if (left.waitingSinceMs !== right.waitingSinceMs) {
      return left.waitingSinceMs - right.waitingSinceMs;
    }
    return left.key.localeCompare(right.key);
  });

  working.sort((left, right) => {
    if (left.updatedAtMs !== right.updatedAtMs) {
      return right.updatedAtMs - left.updatedAtMs;
    }
    return left.key.localeCompare(right.key);
  });

  review.sort((left, right) => {
    if (left.updatedAtMs !== right.updatedAtMs) {
      return right.updatedAtMs - left.updatedAtMs;
    }
    return left.key.localeCompare(right.key);
  });

  return { needsYou, working, review };
}

/** Picks the oldest item needing attention, stepping past the currently active item when another exists. */
export function pickNextNeedingYou(
  lanes: Pick<BoardLanes, "needsYou">,
  currentKey?: string | null,
): BoardEntry | null {
  if (lanes.needsYou.length === 0) return null;
  if (!currentKey) return lanes.needsYou[0] ?? null;
  const currentIndex = lanes.needsYou.findIndex((entry) => entry.key === currentKey);
  if (currentIndex === -1) return lanes.needsYou[0] ?? null;
  if (lanes.needsYou.length === 1) return lanes.needsYou[0] ?? null;
  return lanes.needsYou[(currentIndex + 1) % lanes.needsYou.length] ?? null;
}

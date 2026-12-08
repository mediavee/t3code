import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveBoardLanes,
  pickNextNeedingYou,
  type BoardEntry,
  type BoardLanes,
  type BoardThreadSource,
} from "@t3tools/client-runtime/state/board-lanes";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { rollUpThreadFleet, isFleetChildOf } from "@t3tools/client-runtime/state/thread-fleet";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  ScopedThreadRef,
  WorkflowQuestion,
  WorkflowRun,
} from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useContext, useEffect, useState } from "react";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { useWorkflowEnvironmentIds } from "../components/workflows/useWorkflowEnvironmentIds";
import { useStableCallback } from "../hooks/useStableCallback";
import { registerNextNeedingYou } from "../nextNeedingYou";
import { useQuietThreadShells, useServerConfigs } from "./entities";
import { serverEnvironment } from "./server";
import { useUiStateStore } from "../uiStateStore";
import { resolveThreadRouteTarget } from "../threadRoutes";

const EMPTY_LANES: BoardLanes = {
  needsYou: [],
  working: [],
  review: [],
};

function readWorkflowSnapshotsForBoard(
  registry: NonNullable<React.ContextType<typeof RegistryContext>>,
  workflowEnvironmentIds: ReadonlyArray<EnvironmentId>,
): {
  readonly workflowRuns: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly run: WorkflowRun;
  }>;
  readonly workflowQuestions: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly question: WorkflowQuestion;
  }>;
} {
  const workflowRuns: Array<{ readonly environmentId: EnvironmentId; readonly run: WorkflowRun }> =
    [];
  const workflowQuestions: Array<{
    readonly environmentId: EnvironmentId;
    readonly question: WorkflowQuestion;
  }> = [];

  for (const environmentId of workflowEnvironmentIds) {
    const result = registry.get(serverEnvironment.workflowsLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result)) continue;
    const snapshot = result.value;
    for (const run of snapshot.runs) {
      workflowRuns.push({ environmentId, run });
    }
    for (const question of snapshot.questions) {
      workflowQuestions.push({ environmentId, question });
    }
  }

  return { workflowRuns, workflowQuestions };
}

export function useCommandBoardData(options?: { readonly includeWorkflows?: boolean }): {
  readonly lanes: BoardLanes;
  readonly needsYouCount: number;
  readonly totalCount: number;
} {
  const shells = useQuietThreadShells(true);
  const serverConfigs = useServerConfigs();
  const threadLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const workflowEnvironmentIds = useWorkflowEnvironmentIds();
  const registry = useContext(RegistryContext);
  const includeWorkflows = options?.includeWorkflows !== false;
  const [now] = useState(() => new Date().toISOString());

  if (shells.length === 0 && (!includeWorkflows || workflowEnvironmentIds.length === 0)) {
    return { lanes: EMPTY_LANES, needsYouCount: 0, totalCount: 0 };
  }

  const knownShellKeys = new Set(
    shells.map((shell) => threadKey(scopeThreadRef(shell.environmentId, shell.id))),
  );
  const delegatedUnderParent = new Set<string>();
  for (const shell of shells) {
    const delegatedFrom = shell.delegatedFrom;
    if (delegatedFrom != null) {
      const parentKey = threadKey(
        scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId),
      );
      if (knownShellKeys.has(parentKey)) {
        delegatedUnderParent.add(threadKey(scopeThreadRef(shell.environmentId, shell.id)));
      }
    }
  }

  const sources: Array<BoardThreadSource> = [];
  for (const shell of shells) {
    if (shell.deletedAt !== null) continue;
    if (shell.lineage.sideChat === true) continue;
    const ref: ScopedThreadRef = scopeThreadRef(shell.environmentId, shell.id);
    if (isShownUnderParent(ref, shell.lineage, delegatedUnderParent)) {
      continue;
    }

    const children = shells
      .filter((candidate) => isFleetChildOf(ref, candidate.environmentId, candidate.source))
      .map((candidate) => ({
        environmentId: candidate.environmentId,
        thread: candidate.source,
      }));
    const fleet = rollUpThreadFleet(children);

    const openPullRequestCount = visibleThreadPullRequests(shell.pullRequests).filter((link) => {
      const prState = link.snapshot?.state;
      return prState !== "merged" && prState !== "closed";
    }).length;

    const configLoaded = serverConfigs.has(shell.environmentId);
    const lastVisitedAt = resolveThreadLastVisitedAt(
      shell.lastVisitedAt,
      threadLastVisitedAtById[scopedThreadKey(ref)],
    );

    sources.push({
      ref,
      projectId: shell.projectId,
      title: shell.title,
      updatedAt: shell.updatedAt,
      createdAt: shell.createdAt,
      archivedAt: shell.archivedAt,
      settledOverride: shell.settledOverride,
      snoozed: configLoaded && effectiveSnoozed(shell, { now }),
      hasPendingApprovals: shell.hasPendingApprovals,
      hasPendingUserInput: shell.hasPendingUserInput,
      ...(shell.pendingSubagentRequest !== undefined
        ? { pendingSubagentRequest: shell.pendingSubagentRequest }
        : {}),
      ...(shell.pendingGuestMessageCount !== undefined
        ? { pendingGuestMessageCount: shell.pendingGuestMessageCount }
        : {}),
      runtime: shell.runtime,
      ...(shell.blockedOnThreadWait !== undefined
        ? { blockedOnThreadWait: shell.blockedOnThreadWait }
        : {}),
      ...(shell.connectionPhase !== undefined ? { connectionPhase: shell.connectionPhase } : {}),
      ...(shell.remoteWorking !== undefined ? { remoteWorking: shell.remoteWorking } : {}),
      pendingBackgroundTasks: shell.pendingBackgroundTasks,
      latestRun: shell.latestRun,
      lastVisitedAt,
      openPullRequestCount,
      fleet,
      pendingRequestCreatedAt: shell.pendingUserInputAt ?? shell.updatedAt,
    });
  }

  const workflowData =
    includeWorkflows && registry !== null && workflowEnvironmentIds.length > 0
      ? readWorkflowSnapshotsForBoard(registry, workflowEnvironmentIds)
      : { workflowRuns: [], workflowQuestions: [] };

  const lanes = deriveBoardLanes({
    threads: sources,
    workflowRuns: workflowData.workflowRuns,
    workflowQuestions: workflowData.workflowQuestions,
  });

  return {
    lanes,
    needsYouCount: lanes.needsYou.length,
    totalCount: lanes.needsYou.length + lanes.working.length + lanes.review.length,
  };
}

export function useOpenBoardEntry() {
  const navigate = useNavigate();
  return useStableCallback((entry: BoardEntry) => {
    if (entry.kind === "workflow") {
      void navigate({
        to: "/workflows",
        search: {
          env: entry.environmentId,
          run: entry.runId,
          ...(entry.workflowState === "question" ? { view: "queue" as const } : {}),
        },
      });
      return;
    }
    const targetRef =
      entry.needsYouReason === "fleet_blocked" && entry.fleet?.firstBlocked
        ? entry.fleet.firstBlocked
        : entry.ref;
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: targetRef.environmentId,
        threadId: targetRef.threadId,
      },
    });
  });
}

/** Registers the global "Next needing you" shortcut across all connected environments. */
export function useRegisterGlobalNextNeedingYou(): number {
  const { lanes, needsYouCount } = useCommandBoardData();
  const openEntry = useOpenBoardEntry();
  const currentThreadKey = useLocation({
    select: (location) => {
      const segments = location.pathname.split("/").filter(Boolean);
      if (segments.length !== 2) return null;
      const target = resolveThreadRouteTarget({
        environmentId: segments[0],
        threadId: segments[1],
      });
      return target?.kind === "server" ? threadKey(target.threadRef) : null;
    },
  });

  const jump = useStableCallback(() => {
    const next = pickNextNeedingYou(lanes, currentThreadKey);
    if (next === null) return false;
    openEntry(next);
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the global Next needing you shortcut target in module registry
  useEffect(() => registerNextNeedingYou(jump), [jump]);
  return needsYouCount;
}

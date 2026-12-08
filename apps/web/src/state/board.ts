import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveBoardLanes,
  pickNextNeedingYou,
  type BoardEntry,
  type BoardLanes,
  type BoardThreadSource,
} from "@t3tools/client-runtime/state/board-lanes";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  rollUpThreadFleet,
  type ThreadFleetChild,
} from "@t3tools/client-runtime/state/thread-fleet";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type ScopedThreadRef,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { environmentCatalog } from "../connection/catalog";
import { useStableCallback } from "../hooks/useStableCallback";
import { registerNextNeedingYou } from "../nextNeedingYou";
import { useQuietThreadShells, useServerConfigs } from "./entities";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { useUiStateStore } from "../uiStateStore";
import { resolveThreadRouteTarget } from "../threadRoutes";

const EMPTY_LANES: BoardLanes = {
  needsYou: [],
  working: [],
  review: [],
};

const EMPTY_WORKFLOW_DATA = {
  workflowRuns: [] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly run: WorkflowRun;
  }>,
  workflowQuestions: [] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly question: WorkflowQuestion;
  }>,
};

const boardWorkflowSnapshotsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  const catalog = get(environmentCatalog.catalogValueAtom);
  const workflowRuns: Array<{ readonly environmentId: EnvironmentId; readonly run: WorkflowRun }> =
    [];
  const workflowQuestions: Array<{
    readonly environmentId: EnvironmentId;
    readonly question: WorkflowQuestion;
  }> = [];

  for (const environmentId of catalog.entries.keys()) {
    const config = configs.get(environmentId);
    if (!config?.settings.workflowsEnabled) continue;
    const result = get(serverEnvironment.workflowsLive({ environmentId, input: {} }));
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
}).pipe(Atom.withLabel("web-board-workflow-snapshots"));

const IDLE_WORKFLOW_DATA_ATOM = Atom.make(EMPTY_WORKFLOW_DATA);

export function useCommandBoardData(options?: { readonly includeWorkflows?: boolean }): {
  readonly lanes: BoardLanes;
  readonly needsYouCount: number;
  readonly totalCount: number;
} {
  const shells = useQuietThreadShells(false);
  const serverConfigs = useServerConfigs();
  const threadLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const includeWorkflows = options?.includeWorkflows !== false;
  const workflowData = useAtomValue(
    includeWorkflows ? boardWorkflowSnapshotsAtom : IDLE_WORKFLOW_DATA_ATOM,
  );
  const [now, setNow] = useState(() => new Date().toISOString());

  const hasAnySnoozed = shells.some((shell) => shell.snoozedUntil !== null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Periodic clock tick while snoozed threads exist so expired snoozes resurface.
  useEffect(() => {
    if (!hasAnySnoozed) return;
    const id = window.setInterval(() => {
      setNow(new Date().toISOString());
    }, 60_000);
    return () => window.clearInterval(id);
  }, [hasAnySnoozed]);

  if (
    shells.length === 0 &&
    workflowData.workflowRuns.length === 0 &&
    workflowData.workflowQuestions.length === 0
  ) {
    return { lanes: EMPTY_LANES, needsYouCount: 0, totalCount: 0 };
  }

  const knownShellKeys = new Set<string>();
  const delegatedUnderParent = new Set<string>();
  const fleetChildrenByParentKey = new Map<string, Array<ThreadFleetChild>>();

  for (const shell of shells) {
    knownShellKeys.add(threadKey(scopeThreadRef(shell.environmentId, shell.id)));
  }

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

    // Index fleet children in O(n) using the exact same rules as `isFleetChildOf`.
    if (
      shell.archivedAt !== null ||
      shell.lineage.sideChat === true ||
      isProviderNativeSubagentThread(shell.source)
    ) {
      continue;
    }
    let fleetParentKey: string | null = null;
    if (shell.lineage.relationshipToParent === "subagent" && shell.lineage.parentThreadId != null) {
      fleetParentKey = threadKey(scopeThreadRef(shell.environmentId, shell.lineage.parentThreadId));
    } else if (shell.delegatedFrom != null) {
      fleetParentKey = threadKey(
        scopeThreadRef(shell.delegatedFrom.environmentId, shell.delegatedFrom.threadId),
      );
    }
    if (fleetParentKey !== null) {
      const list = fleetChildrenByParentKey.get(fleetParentKey);
      const item: ThreadFleetChild = {
        environmentId: shell.environmentId,
        thread: shell.source,
      };
      if (list) list.push(item);
      else fleetChildrenByParentKey.set(fleetParentKey, [item]);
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

    const fleet = rollUpThreadFleet(fleetChildrenByParentKey.get(threadKey(ref)) ?? []);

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
  // Avoid mounting workflowsLive subscriptions across every server just for the sidebar badge; /board mounts them on demand.
  const { lanes, needsYouCount } = useCommandBoardData({ includeWorkflows: false });
  const openEntry = useOpenBoardEntry();
  const lastJumpedKeyRef = useRef<string | null>(null);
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
    // Fall back to the last jumped key when navigating to a fleet child or workflow queue doesn't match the parent thread URL.
    const currentKey =
      currentThreadKey !== null && lanes.needsYou.some((entry) => entry.key === currentThreadKey)
        ? currentThreadKey
        : lastJumpedKeyRef.current;
    const next = pickNextNeedingYou(lanes, currentKey);
    if (next === null) return false;
    lastJumpedKeyRef.current = next.key;
    openEntry(next);
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the global Next needing you shortcut target in module registry
  useEffect(() => registerNextNeedingYou(jump), [jump]);
  return needsYouCount;
}

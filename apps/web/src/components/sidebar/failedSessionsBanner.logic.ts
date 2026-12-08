import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isTransientProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export const FAILED_SESSIONS_WINDOW_MS = 60 * 60 * 1_000;

export interface FailedSessionsGroup {
  readonly environmentId: EnvironmentId;
  readonly count: number;
  /** Set only when several environments have failures, so their rows can be told apart. */
  readonly environmentLabel: string | null;
}

/** Resume all's `since`, taken when the user clicks so a long-open banner covers the same hour. */
export const failedSessionsSince = (nowMs: number) =>
  new Date(nowMs - FAILED_SESSIONS_WINDOW_MS).toISOString();

/**
 * Threads per environment whose latest run failed on a transient provider error in the last
 * hour, the ones Resume all can resume. `resumedAt` hides failures older than the last Resume
 * all, so a thread the server declined does not keep the banner up.
 */
export function failedSessionsGroups(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  nowMs: number,
  resumedAt: ReadonlyMap<EnvironmentId, number>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
): {
  readonly groups: ReadonlyArray<FailedSessionsGroup>;
  /** When the oldest counted failure leaves the window. */
  readonly expiresAtMs: number | null;
} {
  const windowStartMs = nowMs - FAILED_SESSIONS_WINDOW_MS;
  const counts = new Map<EnvironmentId, number>();
  let oldestMs: number | null = null;
  for (const shell of shells) {
    const completedAt = shell.latestRun?.completedAt;
    if (
      shell.latestRun?.status !== "failed" ||
      completedAt == null ||
      shell.archivedAt !== null ||
      shell.settledOverride === "settled" ||
      // A delegated task's failure already woke its parent, which owns the retry.
      shell.lineage.relationshipToParent === "subagent" ||
      shell.delegatedFrom !== null ||
      (shell.snoozedUntil !== null && Date.parse(shell.snoozedUntil) > nowMs) ||
      !isTransientProviderFailure({
        class: shell.runtime?.lastErrorClass,
        retryable: shell.runtime?.lastErrorRetryable,
      })
    )
      continue;
    const failedMs = Date.parse(completedAt);
    if (
      !(failedMs >= windowStartMs) ||
      failedMs < (resumedAt.get(shell.environmentId) ?? -Infinity)
    )
      continue;
    counts.set(shell.environmentId, (counts.get(shell.environmentId) ?? 0) + 1);
    oldestMs = oldestMs === null ? failedMs : Math.min(oldestMs, failedMs);
  }
  return {
    groups: [...counts].map(([environmentId, count]) => ({
      environmentId,
      count,
      environmentLabel: counts.size > 1 ? (environmentLabels.get(environmentId) ?? null) : null,
    })),
    expiresAtMs: oldestMs === null ? null : oldestMs + FAILED_SESSIONS_WINDOW_MS,
  };
}

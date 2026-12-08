import type { ThreadFleetRollup } from "@t3tools/client-runtime/state/thread-fleet";
import { useGT, part, plural } from "gt-react-native";

/** The strip's labels: the waiting chip, then each non-zero count. */
export function useThreadFleetLabels(fleet: ThreadFleetRollup | null) {
  const gt = useGT();
  if (fleet === null) return null;
  const counts = [
    fleet.running > 0 &&
      gt`${plural({ count: fleet.running }, { one: part`${{ count: fleet.running }} running`, other: part`${{ count: fleet.running }} running` })}`,
    fleet.failed > 0 &&
      gt`${plural({ count: fleet.failed }, { one: part`${{ count: fleet.failed }} failed`, other: part`${{ count: fleet.failed }} failed` })}`,
    fleet.done > 0 &&
      gt`${plural({ count: fleet.done }, { one: part`${{ count: fleet.done }} done`, other: part`${{ count: fleet.done }} done` })}`,
    fleet.openPullRequests > 0 &&
      gt`${plural({ count: fleet.openPullRequests }, { one: part`${{ count: fleet.openPullRequests }} open PR`, other: part`${{ count: fleet.openPullRequests }} open PRs` })}`,
  ].filter((label) => label !== false);
  return {
    waiting:
      fleet.firstBlocked === null
        ? null
        : gt`${plural({ count: fleet.blocked }, { one: part`${{ count: fleet.blocked }} waiting for an answer`, other: part`${{ count: fleet.blocked }} waiting for an answer` })}`,
    counts,
  };
}

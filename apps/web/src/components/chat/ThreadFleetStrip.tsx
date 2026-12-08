import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useGT, part, plural } from "gt-react";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { threadFleetAtom } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";

/** Where the children this thread started stand, so nobody has to ask. */
export function ThreadFleetStrip({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const fleet = useAtomValue(threadFleetAtom(threadRef));
  const navigate = useNavigate();
  const gt = useGT();
  if (fleet === null) return null;
  const firstBlocked = fleet.firstBlocked;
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
  return (
    <div
      role="group"
      aria-label={gt`Child threads`}
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground"
    >
      {firstBlocked !== null ? (
        <Button
          size="micro"
          variant="warning-outline"
          onClick={() =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(firstBlocked),
            })
          }
        >
          {gt`${plural({ count: fleet.blocked }, { one: part`${{ count: fleet.blocked }} waiting for an answer`, other: part`${{ count: fleet.blocked }} waiting for an answer` })}`}
        </Button>
      ) : null}
      {counts.map((label) => (
        <span key={label}>{label}</span>
      ))}
    </div>
  );
}

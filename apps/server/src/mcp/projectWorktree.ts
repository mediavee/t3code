import * as Effect from "effect/Effect";

import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/**
 * An agent may bind work only to a checkout the project's repository lists as its worktree.
 * Returns the path Git registered, so the thread stays bound to that worktree.
 */
export const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const registered = yield* git
    .findWorktreePath(workspaceRoot, worktreePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (registered !== null) return registered;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

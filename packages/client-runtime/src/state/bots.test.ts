import { BotId, BotRoutineId, IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyBotStreamEvent, botMonogram, findBotOwnerInSnapshot } from "./bots.ts";

const iso = "2026-12-08T00:00:00.000Z" as IsoDateTime;

describe("bots client-runtime state", () => {
  it("applies stream snapshots, upserts, routines, ownership, and deletes", () => {
    const botA = {
      id: BotId.make("bot_a"),
      handle: "pr-reviewer",
      name: "PR Reviewer",
      description: "",
      homeProjectId: ProjectId.make("proj_1"),
      allowedProjectIds: [ProjectId.make("proj_1")],
      defaultModelSelection: null,
      runtimeMode: "full-access" as const,
      memoryProvider: { kind: "builtin" as const },
      hasHindsightApiKey: false,
      maxRunsPerDay: 30,
      runsToday: 0,
      mainThreadId: ThreadId.make("t_main"),
      archivedAt: null,
      createdAt: iso,
      updatedAt: iso,
    };

    let state = applyBotStreamEvent(undefined, {
      type: "snapshot",
      snapshot: { bots: [], routines: [], threadOwners: {} },
    });
    state = applyBotStreamEvent(state, { type: "botUpserted", bot: botA });
    expect(state.bots).toHaveLength(1);
    expect(findBotOwnerInSnapshot(state, ThreadId.make("t_main"))?.id).toBe(botA.id);

    state = applyBotStreamEvent(state, {
      type: "routineUpserted",
      routine: {
        id: BotRoutineId.make("br_1"),
        botId: botA.id,
        playbookPath: "playbooks/triage-open-prs.md",
        name: "Hourly PRs",
        schedule: { type: "interval", everyMs: 3_600_000 },
        enabled: true,
        nextRunAt: iso,
        lastRunAt: null,
        lastRunThreadId: null,
        lastGateResult: null,
        lastGateError: null,
        createdAt: iso,
        updatedAt: iso,
      },
    });
    expect(state.routines).toHaveLength(1);

    state = applyBotStreamEvent(state, { type: "botDeleted", botId: botA.id });
    expect(state.bots).toHaveLength(0);
    expect(state.routines).toHaveLength(0);
    expect(findBotOwnerInSnapshot(state, ThreadId.make("t_main"))).toBeNull();
  });

  it("derives clean 2-letter monograms", () => {
    expect(botMonogram("PR Reviewer", "pr-reviewer")).toBe("PR");
    expect(botMonogram("Guardian", "guardian")).toBe("GU");
  });
});

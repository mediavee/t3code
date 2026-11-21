import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpLaunchModelSelection,
  fleetWorkState,
  literalTemplateRefusal,
} from "./orchestratorMcp.ts";

const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);

describe("orchestrator MCP contracts", () => {
  it("refuses a key a delegate target or launch model selection does not have", () => {
    for (const target of [
      { modelSelection: { model: "gpt-5.4" } },
      JSON.stringify({ model: "gpt-5.4", effort: "max" }),
    ]) {
      expect(() => decodeDelegateTaskInput({ task: "Review.", target })).toThrow(
        /Unknown key "(modelSelection|effort)" in target\. Accepted keys: providerInstanceId, driverKind, model, options, environmentId, projectId\./,
      );
    }
    expect(
      decodeDelegateTaskInput({
        task: "Review.",
        target: { model: "gpt-5.4", options: { effort: "max" } },
      }).target,
    ).toEqual({ model: "gpt-5.4", options: [{ id: "effort", value: "max" }] });

    const decodeSelection = Schema.decodeUnknownSync(OrchestratorMcpLaunchModelSelection);
    expect(() => decodeSelection({ instanceId: "codex", model: "gpt-5.4", effort: "max" })).toThrow(
      'Unknown key "effort" in modelSelection. Accepted keys: provider, instanceId, model, options.',
    );
    expect(decodeSelection({ provider: "codex", model: "gpt-5.4" })).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });

  it("names the placeholder or file substitution a prompt still holds", () => {
    expect(literalTemplateRefusal("task", "Review.\n\n<<BRIEF>>")).toContain('"<<BRIEF>>"');
    expect(literalTemplateRefusal("task", "Do {{ task_name }}.")).toContain('"{{ task_name }}"');
    for (const text of ["$(cat brief.md)", "x $(<brief.md) y", " `cat brief.md`\n"]) {
      expect(literalTemplateRefusal("task", text)).toContain("allowLiteralTemplates: true");
    }
    for (const text of [
      'git worktree add "$(mktemp -d)/wt"',
      '{{ secrets["NAME"].KEY }}',
      "a << b >> c",
      "run: echo ${{ github.sha }}",
      "Read it with `cat brief.md`.",
    ]) {
      expect(literalTemplateRefusal("task", text)).toBeUndefined();
    }
  });

  it.each([
    [
      "a question first",
      { status: "running", activityRunStatus: "running" },
      true,
      false,
      "needs_answer",
    ],
    [
      "a turn blocked on its children",
      { status: "running", activityRunStatus: "running", blockedOnThreadWait: true },
      false,
      false,
      "waiting_for_children",
    ],
    [
      "a running turn",
      { status: "running", activityRunStatus: "running" },
      false,
      false,
      "working",
    ],
    ["an ended turn holding work", { status: "completed" }, false, true, "waiting_for_children"],
    ["an interrupted turn", { status: "interrupted" }, false, false, "failed"],
    ["a cancelled turn", { status: "cancelled" }, false, false, "done"],
  ] as const)("reads %s as a fleet state", (_, child, needsAnswer, holds, expected) => {
    expect(fleetWorkState(child, needsAnswer, holds)).toBe(expected);
  });
});

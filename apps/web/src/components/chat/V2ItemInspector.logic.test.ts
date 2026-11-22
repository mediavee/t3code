import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { DateTime } from "effect";
import { expect, it } from "vite-plus/test";

import { inspectorRepeatsLabel } from "./V2ItemInspector.logic";

it("keeps a trimmed search expandable so it can say its results were removed", () => {
  const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
  const base = {
    id: TurnItemId.make("item:search"),
    threadId: ThreadId.make("thread:search"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  } as const;
  const searches: ReadonlyArray<OrchestrationV2TurnItem> = [
    { ...base, type: "web_search", patterns: ["effect schema"] },
    { ...base, type: "file_search", pattern: "effect schema" },
  ];
  for (const search of searches) {
    expect(inspectorRepeatsLabel(search, "effect schema")).toBe(true);
    expect(inspectorRepeatsLabel({ ...search, detailsRemoved: true }, "effect schema")).toBe(false);
  }
});

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { DateTime } from "effect";
import { expect, it } from "vite-plus/test";

import { fileChangeInspectorPaths, inspectorRepeatsLabel } from "./V2ItemInspector.logic";

it("shows one absolute path for a routine edit", () => {
  const item = {
    fileName: "/repo/src/edited.ts",
    changes: [{ operation: "update", path: "src/edited.ts" }],
  };
  expect(fileChangeInspectorPaths(item, "/repo")).toEqual({
    filePath: "/repo/src/edited.ts",
    lines: [],
  });
  expect(fileChangeInspectorPaths({ fileName: "src/edited.ts" }, "D:\\repo")).toEqual({
    filePath: "D:\\repo\\src\\edited.ts",
    lines: [],
  });
});

it("shows the absolute paths on both sides of a rename", () => {
  const item = {
    fileName: "/repo/src/new-name.ts",
    changes: [{ operation: "update", path: "/repo/src/new-name.ts", oldPath: "src/old-name.ts" }],
  };
  expect(fileChangeInspectorPaths(item, "/repo").lines.map(({ text }) => text)).toEqual([
    "update /repo/src/old-name.ts → /repo/src/new-name.ts",
  ]);
});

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

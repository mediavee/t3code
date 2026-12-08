import type { ThreadFleetRollup } from "@t3tools/client-runtime/state/thread-fleet";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";

import { useThreadFleetLabels } from "./useThreadFleetLabels";

const environmentId = EnvironmentId.make("environment-1");
const waitedLongest = { environmentId, threadId: ThreadId.make("thread-asking") };

function labelsFor(fleet: ThreadFleetRollup | null) {
  let labels: ReturnType<typeof useThreadFleetLabels> | undefined;
  function Probe() {
    const current = useThreadFleetLabels(fleet);
    useLayoutEffect(() => {
      labels = current;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  act(() => root.unmount());
  return labels;
}

describe("ThreadFleetStrip", () => {
  it("labels the waiting children first, then each non-zero count", () => {
    expect(
      labelsFor({
        running: 2,
        blocked: 1,
        failed: 0,
        done: 3,
        openPullRequests: 1,
        firstBlocked: waitedLongest,
      }),
    ).toEqual({ waiting: "1 waiting for an answer", counts: ["2 running", "3 done", "1 open PR"] });
  });

  it("shows nothing for a thread that started no children", () => {
    expect(labelsFor(null)).toBeNull();
  });
});

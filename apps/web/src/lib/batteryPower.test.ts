import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { startBatteryPowerTracking } from "./batteryPower";

function stubRoot() {
  const attributes = new Set<string>();
  vi.stubGlobal("document", {
    documentElement: {
      toggleAttribute: (name: string, force: boolean) =>
        force ? attributes.add(name) : attributes.delete(name),
    },
  });
  return attributes;
}

describe("startBatteryPowerTracking", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maintains data-on-battery on the document root from desktopBridge power state pushes", async () => {
    const attributes = stubRoot();
    const listeners = new Set<(onBattery: boolean) => void>();
    startBatteryPowerTracking({
      getOnBatteryPower: async () => true,
      onPowerStateChanged: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });
    await Promise.resolve();
    expect(attributes.has("data-on-battery")).toBe(true);

    for (const listener of listeners) listener(false);
    expect(attributes.has("data-on-battery")).toBe(false);

    for (const listener of listeners) listener(true);
    expect(attributes.has("data-on-battery")).toBe(true);
  });

  it("leaves data-on-battery unset when desktopBridge power state APIs are absent", () => {
    const attributes = stubRoot();
    startBatteryPowerTracking(undefined);
    startBatteryPowerTracking({});
    expect(attributes.size).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts/ipc";
import * as IpcChannels from "./ipc/channels.ts";
import { makePreloadIpcCaches } from "./preloadIpcCaches.ts";

describe("preload IPC caches", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("caches local environment sync reads and invalidates on push events, setter, and TTL", async () => {
    const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let bootstraps: DesktopEnvironmentBootstrap[] = [
      {
        id: "primary",
        label: "Local",
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
      },
    ];
    let localEnabled = true;
    let onBatteryPower = false;

    const sendSync = vi.fn((channel: string) => {
      if (channel === IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL) return bootstraps;
      if (channel === IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL) return localEnabled;
      return undefined;
    });
    const invoke = vi.fn(async (channel: string, value?: unknown) => {
      if (channel === IpcChannels.SET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL) {
        localEnabled = Boolean(value);
      }
      if (channel === IpcChannels.GET_ON_BATTERY_POWER_CHANNEL) {
        return onBatteryPower;
      }
      return undefined;
    });
    const bridge = makePreloadIpcCaches({
      sendSync,
      invoke,
      on: (channel, listener) => {
        let set = ipcListeners.get(channel);
        if (!set) {
          set = new Set();
          ipcListeners.set(channel, set);
        }
        set.add(listener);
      },
    });

    const bootstrapCalls = () =>
      sendSync.mock.calls.filter(
        ([channel]) => channel === IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
      ).length;
    const enabledCalls = () =>
      sendSync.mock.calls.filter(
        ([channel]) => channel === IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL,
      ).length;

    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(bootstraps);
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(bootstraps);
    expect(bootstrapCalls()).toBe(1);

    expect(bridge.getLocalEnvironmentEnabled()).toBe(true);
    expect(bridge.getLocalEnvironmentEnabled()).toBe(true);
    expect(enabledCalls()).toBe(1);

    // Push event invalidates caches before notifying renderer listeners.
    let observedInListener: readonly DesktopEnvironmentBootstrap[] = [];
    const unsubscribe = bridge.onLocalEnvironmentsChanged(() => {
      observedInListener = bridge.getLocalEnvironmentBootstraps();
    });

    const nextBootstraps: DesktopEnvironmentBootstrap[] = [
      ...bootstraps,
      {
        id: "wsl:Ubuntu",
        label: "WSL (Ubuntu)",
        runningDistro: "Ubuntu",
        httpBaseUrl: "http://127.0.0.1:3774/",
        wsBaseUrl: "ws://127.0.0.1:3774/",
        bootstrapToken: "tok-2",
      },
    ];
    bootstraps = nextBootstraps;
    for (const handler of ipcListeners.get(IpcChannels.LOCAL_ENVIRONMENTS_CHANGED_CHANNEL) ?? []) {
      handler({});
    }

    expect(observedInListener).toEqual(nextBootstraps);
    expect(bootstrapCalls()).toBe(2);
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(nextBootstraps);
    expect(bootstrapCalls()).toBe(2);

    // Setter invalidates the enabled cache even without a push event.
    await bridge.setLocalEnvironmentEnabled(false);
    expect(bridge.getLocalEnvironmentEnabled()).toBe(false);
    expect(enabledCalls()).toBe(2);

    // TTL expires bootstrap cache after 5 minutes so rotated tokens are picked up.
    vi.advanceTimersByTime(5 * 60_000);
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(nextBootstraps);
    expect(bootstrapCalls()).toBe(3);

    // Battery power state is read once via async invoke, then updated via push events with zero polling.
    const batteryCalls = () =>
      invoke.mock.calls.filter(([channel]) => channel === IpcChannels.GET_ON_BATTERY_POWER_CHANNEL)
        .length;
    expect(await bridge.getOnBatteryPower()).toBe(false);
    expect(await bridge.getOnBatteryPower()).toBe(false);
    expect(batteryCalls()).toBe(1);

    const observedBatteryStates: boolean[] = [];
    const unsubscribePower = bridge.onPowerStateChanged((next) => {
      observedBatteryStates.push(next);
    });
    onBatteryPower = true;
    for (const handler of ipcListeners.get(IpcChannels.POWER_STATE_CHANGED_CHANNEL) ?? []) {
      handler({}, true);
    }
    expect(observedBatteryStates).toEqual([true]);
    expect(await bridge.getOnBatteryPower()).toBe(true);
    expect(batteryCalls()).toBe(1);

    for (const handler of ipcListeners.get(IpcChannels.POWER_STATE_CHANGED_CHANNEL) ?? []) {
      handler({}, false);
    }
    expect(observedBatteryStates).toEqual([true, false]);
    expect(await bridge.getOnBatteryPower()).toBe(false);
    expect(batteryCalls()).toBe(1);

    unsubscribePower();
    unsubscribe();
  });
});

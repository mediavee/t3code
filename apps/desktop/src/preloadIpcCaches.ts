// oxlint-disable effecttsgo/global-date -- Electron sandboxed preload runs outside an Effect runtime.

import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as IpcChannels from "./ipc/channels.ts";

const LOCAL_ENVIRONMENTS_CACHE_TTL_MS = 5 * 60_000;

export interface PreloadIpc {
  readonly sendSync: (channel: string) => unknown;
  readonly invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  readonly on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => void;
}

/**
 * Local environment and power state reads cached per window, so renderers do not pay a sync IPC
 * round trip per read. Push events from the main process invalidate or update the caches.
 */
export function makePreloadIpcCaches(ipc: PreloadIpc) {
  const localEnvironmentsChangedListeners = new Set<() => void>();
  let cachedLocalEnvironmentBootstraps:
    | {
        readonly value: ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>;
        readonly cachedAtMs: number;
      }
    | undefined;
  let cachedLocalEnvironmentEnabled: boolean | undefined;

  const invalidateLocalEnvironmentsCache = () => {
    cachedLocalEnvironmentBootstraps = undefined;
    cachedLocalEnvironmentEnabled = undefined;
  };

  ipc.on(IpcChannels.LOCAL_ENVIRONMENTS_CHANGED_CHANNEL, () => {
    invalidateLocalEnvironmentsCache();
    for (const listener of localEnvironmentsChangedListeners) {
      try {
        listener();
      } catch {}
    }
  });

  const powerStateChangedListeners = new Set<(onBattery: boolean) => void>();
  let cachedOnBatteryPower: boolean | undefined;

  ipc.on(IpcChannels.POWER_STATE_CHANGED_CHANNEL, (_event, onBattery) => {
    if (typeof onBattery !== "boolean") return;
    cachedOnBatteryPower = onBattery;
    for (const listener of powerStateChangedListeners) {
      try {
        listener(onBattery);
      } catch {}
    }
  });

  return {
    getLocalEnvironmentBootstraps: () => {
      const now = Date.now();
      if (
        cachedLocalEnvironmentBootstraps !== undefined &&
        now - cachedLocalEnvironmentBootstraps.cachedAtMs < LOCAL_ENVIRONMENTS_CACHE_TTL_MS
      ) {
        return cachedLocalEnvironmentBootstraps.value;
      }
      const result = ipc.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL);
      if (!Array.isArray(result)) {
        return [];
      }
      const bootstraps = result as ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>;
      cachedLocalEnvironmentBootstraps = { value: bootstraps, cachedAtMs: now };
      return bootstraps;
    },
    getLocalEnvironmentEnabled: () => {
      if (cachedLocalEnvironmentEnabled !== undefined) {
        return cachedLocalEnvironmentEnabled;
      }
      const result = ipc.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL);
      if (typeof result === "boolean") {
        cachedLocalEnvironmentEnabled = result;
        return result;
      }
      return true;
    },
    setLocalEnvironmentEnabled: async (enabled: boolean) => {
      try {
        await ipc.invoke(IpcChannels.SET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL, enabled);
      } finally {
        invalidateLocalEnvironmentsCache();
      }
    },
    onLocalEnvironmentsChanged: (listener: () => void) => {
      localEnvironmentsChangedListeners.add(listener);
      return () => {
        localEnvironmentsChangedListeners.delete(listener);
      };
    },
    getOnBatteryPower: async () => {
      if (cachedOnBatteryPower !== undefined) {
        return cachedOnBatteryPower;
      }
      try {
        const result = await ipc.invoke(IpcChannels.GET_ON_BATTERY_POWER_CHANNEL);
        if (typeof result === "boolean") {
          // Push events may have updated cachedOnBatteryPower while invoke was in flight.
          if (cachedOnBatteryPower === undefined) {
            cachedOnBatteryPower = result;
          }
          return cachedOnBatteryPower;
        }
      } catch {}
      return false;
    },
    onPowerStateChanged: (listener: (onBattery: boolean) => void) => {
      powerStateChangedListeners.add(listener);
      return () => {
        powerStateChangedListeners.delete(listener);
      };
    },
  } satisfies Pick<
    DesktopBridge,
    | "getLocalEnvironmentBootstraps"
    | "getLocalEnvironmentEnabled"
    | "setLocalEnvironmentEnabled"
    | "onLocalEnvironmentsChanged"
    | "getOnBatteryPower"
    | "onPowerStateChanged"
  >;
}

import type { DesktopBridge } from "@t3tools/contracts/ipc";

/** Marks the root element while the desktop host runs on battery, so CSS can drop decorative work. */
export function startBatteryPowerTracking(
  bridge: Pick<DesktopBridge, "getOnBatteryPower" | "onPowerStateChanged"> | undefined,
): void {
  if (!bridge?.getOnBatteryPower || !bridge.onPowerStateChanged) return;
  const apply = (onBattery: boolean) =>
    document.documentElement.toggleAttribute("data-on-battery", onBattery);

  let receivedChange = false;
  bridge.onPowerStateChanged((onBattery) => {
    receivedChange = true;
    apply(onBattery);
  });
  void bridge.getOnBatteryPower().then(
    (onBattery) => {
      if (!receivedChange) apply(onBattery);
    },
    () => undefined,
  );
}

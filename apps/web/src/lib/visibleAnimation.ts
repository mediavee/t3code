import { getDocumentActivity, subscribeDocumentActivity } from "./documentActivity";

interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  view: Window;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
// A thread pop-out draws in its own window, which hides on its own.
const watchedViews = new Map<Window, { count: number; unsubscribe: () => void }>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;
let rootTrackingCount = 0;
let unsubscribeDocumentActivity: (() => void) | null = null;
let batteryTrackingCount = 0;
let unsubscribePowerState: (() => void) | null = null;
let onBatteryPower = false;

function isWindowActive(): boolean {
  return getDocumentActivity().visible;
}

function syncRootBlurredAttribute() {
  if (rootTrackingCount === 0 || typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root) return;
  if (isWindowActive()) {
    delete root.dataset.windowBlurred;
  } else {
    root.dataset.windowBlurred = "true";
  }
}

function syncRootBatteryAttribute() {
  if (batteryTrackingCount === 0 || typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root) return;
  if (onBatteryPower) {
    root.dataset.onBattery = "true";
  } else {
    delete root.dataset.onBattery;
  }
}

function updateAnimation(animation: ObservedAnimation) {
  const running =
    animation.intersecting &&
    getDocumentActivity(animation.view).visible &&
    !reducedMotion?.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

function watchView(view: Window) {
  const watched = watchedViews.get(view);
  if (watched) watched.count += 1;
  else {
    const unsubscribe = subscribeDocumentActivity(updateAnimations, view);
    watchedViews.set(view, { count: 1, unsubscribe });
  }
}

function unwatchView(view: Window) {
  const watched = watchedViews.get(view);
  if (!watched || --watched.count > 0) return;
  watched.unsubscribe();
  watchedViews.delete(view);
}

/**
 * Maintains `data-window-blurred="true"` on the root element while the window is
 * unfocused or hidden so CSS can pause infinite animations and backdrop blurs.
 */
export function startWindowBlurTracking(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }
  rootTrackingCount += 1;
  if (rootTrackingCount === 1) {
    unsubscribeDocumentActivity = subscribeDocumentActivity(syncRootBlurredAttribute);
  }
  syncRootBlurredAttribute();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    rootTrackingCount -= 1;
    if (rootTrackingCount === 0) {
      unsubscribeDocumentActivity?.();
      unsubscribeDocumentActivity = null;
      delete document.documentElement?.dataset.windowBlurred;
    }
  };
}

/**
 * Maintains `data-on-battery="true"` on the root element while the desktop host is on battery power
 * so CSS can disable glass blur and pause cosmetic infinite animations without polling IPC.
 */
export function startBatteryPowerTracking(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }
  batteryTrackingCount += 1;
  if (batteryTrackingCount === 1) {
    const bridge = window.desktopBridge;
    let receivedPush = false;
    unsubscribePowerState =
      bridge?.onPowerStateChanged?.((nextOnBattery) => {
        receivedPush = true;
        onBatteryPower = nextOnBattery;
        syncRootBatteryAttribute();
      }) ?? null;
    void bridge
      ?.getOnBatteryPower?.()
      .then((initialOnBattery) => {
        if (batteryTrackingCount === 0 || receivedPush) return;
        onBatteryPower = initialOnBattery === true;
        syncRootBatteryAttribute();
      })
      .catch(() => {});
  }
  syncRootBatteryAttribute();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    batteryTrackingCount -= 1;
    if (batteryTrackingCount === 0) {
      unsubscribePowerState?.();
      unsubscribePowerState = null;
      onBatteryPower = false;
      delete document.documentElement?.dataset.onBattery;
    }
  };
}

export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    reducedMotion?.addEventListener("change", updateAnimations);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const view = element.ownerDocument.defaultView ?? window;
  const previous = animations.get(element);
  if (previous?.view !== view) {
    if (previous) unwatchView(previous.view);
    watchView(view);
  }
  const animation = { element, view, intersecting: false };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    unwatchView(view);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
    }
  };
}

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  deadlineStore,
  durationClock,
  recordServerClock,
  secondTick,
  toServerClock,
} from "./clock.ts";

describe("deadlineStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips once at the deadline and notifies every subscriber from one timer", () => {
    vi.useFakeTimers({ now: 10_000 });
    const store = deadlineStore(10_500);
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = store.subscribe(first);
    const unsubscribeSecond = deadlineStore(10_500).subscribe(second);
    expect(vi.getTimerCount()).toBe(1);
    expect(store.getSnapshot()).toBe(false);

    vi.advanceTimersByTime(499);
    expect(store.getSnapshot()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(store.getSnapshot()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribeFirst();
    unsubscribeSecond();
  });
});

describe("secondTick", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("advances on wall-clock second boundaries", () => {
    vi.useFakeTimers({ now: 5_250 });
    const listener = vi.fn();
    const unsubscribe = secondTick.subscribe(listener);
    expect(secondTick.getSnapshot()).toBe(5_000);
    vi.advanceTimersByTime(749);
    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(secondTick.getSnapshot()).toBe(6_000);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("pauses while document is hidden and syncs immediately when visible again", () => {
    vi.useFakeTimers({ now: 10_200 });
    let visibilityState: DocumentVisibilityState = "visible";
    const docTarget = new EventTarget();
    Object.defineProperty(docTarget, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
    vi.stubGlobal("document", docTarget);

    const listener = vi.fn();
    const unsubscribe = secondTick.subscribe(listener);
    try {
      expect(secondTick.getSnapshot()).toBe(10_000);
      expect(vi.getTimerCount()).toBe(1);

      visibilityState = "hidden";
      docTarget.dispatchEvent(new Event("visibilitychange"));
      expect(vi.getTimerCount()).toBe(0);

      vi.advanceTimersByTime(5_000);
      expect(listener).not.toHaveBeenCalled();
      // Snapshot stays stable while subscribed and hidden (useSyncExternalStore contract).
      expect(secondTick.getSnapshot()).toBe(10_000);

      visibilityState = "visible";
      docTarget.dispatchEvent(new Event("visibilitychange"));
      expect(secondTick.getSnapshot()).toBe(15_000);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(800);
      expect(secondTick.getSnapshot()).toBe(16_000);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not arm a timer when subscribed while already hidden", () => {
    vi.useFakeTimers({ now: 20_000 });
    let visibilityState: DocumentVisibilityState = "hidden";
    const docTarget = new EventTarget();
    Object.defineProperty(docTarget, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
    vi.stubGlobal("document", docTarget);

    const listener = vi.fn();
    const unsubscribe = secondTick.subscribe(listener);
    try {
      expect(vi.getTimerCount()).toBe(0);

      vi.advanceTimersByTime(3_000);
      expect(listener).not.toHaveBeenCalled();

      visibilityState = "visible";
      docTarget.dispatchEvent(new Event("visibilitychange"));
      expect(secondTick.getSnapshot()).toBe(23_000);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      unsubscribe();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("server clock", () => {
  const HOUR = 3_600_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["ahead", HOUR],
    ["behind", -HOUR],
  ])("times a duration the host started while its clock runs %s", (name, skewMs) => {
    const now = 10 * HOUR;
    vi.useFakeTimers({ now });
    const environmentId = EnvironmentId.make(`duration-${name}`);
    const startedAtMs = now + skewMs;
    recordServerClock(environmentId, {
      serverTimeMs: startedAtMs,
      requestedAtMs: now,
      receivedAtMs: now,
    });
    const clock = durationClock(environmentId, startedAtMs);
    const elapsedMs = () => clock.getSnapshot() - startedAtMs;
    const listener = vi.fn();
    const unsubscribe = clock.subscribe(listener);

    vi.advanceTimersByTime(300);
    expect(elapsedMs()).toBe(300);
    expect(listener).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(9_700);
    expect(elapsedMs()).toBe(10_000);
    listener.mockClear();
    vi.advanceTimersByTime(2_500);
    expect(elapsedMs()).toBe(12_000);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("counts from a host clock running ahead, minus only the reply's latency", () => {
    const environmentId = EnvironmentId.make("ahead");
    recordServerClock(environmentId, {
      serverTimeMs: HOUR + 1_000,
      requestedAtMs: 900,
      receivedAtMs: 1_050,
    });
    expect(toServerClock(environmentId, 2_050)).toBe(HOUR + 2_000);
  });

  it("counts from a host clock running behind, minus only the request's latency", () => {
    const environmentId = EnvironmentId.make("behind");
    recordServerClock(environmentId, {
      serverTimeMs: 1_000,
      requestedAtMs: HOUR + 900,
      receivedAtMs: HOUR + 1_050,
    });
    expect(toServerClock(environmentId, HOUR + 1_900)).toBe(2_000);
  });
});

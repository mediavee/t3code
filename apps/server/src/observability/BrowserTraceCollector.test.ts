import { assert, expect, it } from "@effect/vitest";
import type {
  EffectTraceRecord,
  OtlpTraceRecord,
  TraceRecord,
  TraceSink,
} from "@t3tools/shared/observability";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Effect from "effect/Effect";

import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";

const span = (overrides: Partial<OtlpTraceRecord>): OtlpTraceRecord => ({
  type: "otlp-span",
  name: "EnvironmentRegistry.getEntry",
  kind: "internal",
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  sampled: true,
  startTimeUnixNano: "1000000",
  endTimeUnixNano: "1100000",
  durationMs: 0.1,
  attributes: routineSpan,
  events: [],
  links: [],
  resourceAttributes: {},
  scope: { attributes: {} },
  status: { code: "0" },
  ...overrides,
});

const collect = (records: ReadonlyArray<TraceRecord>, sampleRoutineSpans: boolean) =>
  Effect.gen(function* () {
    const written: Array<string> = [];
    const sink: TraceSink = {
      filePath: "unused",
      push: (record) => written.push(record.spanId),
      flush: Effect.void,
      flushSync: () => {},
      close: () => Effect.void,
    };
    yield* BrowserTraceCollector.make(sink, { sampleRoutineSpans }).record(records);
    return written;
  });

it.effect("samples fast successful routine client spans like local routine spans", () =>
  Effect.gen(function* () {
    const records = [
      span({ spanId: "routine-fast" }),
      span({ spanId: "routine-sampled00" }),
      span({ spanId: "not-routine", attributes: {} }),
      span({ spanId: "slow", durationMs: 25 }),
      span({ spanId: "failed", status: { code: "2", message: "boom" } }),
      span({
        spanId: "interrupted",
        attributes: { ...routineSpan, "effect.fiber.interrupted": true },
      }),
      span({
        spanId: "with-event",
        events: [{ name: "log", timeUnixNano: "1050000", attributes: {} }],
      }),
    ];

    expect(yield* collect(records, true)).toEqual([
      "routine-sampled00",
      "not-routine",
      "slow",
      "failed",
      "interrupted",
      "with-event",
    ]);
    expect(yield* collect(records, false)).toHaveLength(records.length);
  }),
);

it.effect("trims bloated browser resource attributes before writing local trace records", () =>
  Effect.gen(function* () {
    const pushed: TraceRecord[] = [];
    const sink: TraceSink = {
      filePath: "/tmp/test.trace.ndjson",
      push: (record) => {
        pushed.push(record);
      },
      flush: Effect.void,
      flushSync: () => undefined,
      close: () => Effect.void,
    };
    const collector = BrowserTraceCollector.make(sink, { sampleRoutineSpans: false });

    const otlpRecord: OtlpTraceRecord = {
      type: "otlp-span",
      name: "EnvironmentRpc.request",
      kind: "internal",
      traceId: "trace-1",
      spanId: "span-1",
      sampled: true,
      startTimeUnixNano: "1000000",
      endTimeUnixNano: "2000000",
      durationMs: 1,
      attributes: { "rpc.method": "server.getConfig" },
      resourceAttributes: {
        "service.name": "t3code-web",
        "service.version": "0.1.12",
        "service.instance.id": "instance-1",
        "t3code.client.surface": "desktop",
        "t3code.release.channel": "nightly",
        "browser.mobile": false,
        "user_agent.original": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)...",
        "browser.brands": ["Chromium 134", "Not:A-Brand 24"],
        "browser.platform": "macOS",
        "telemetry.sdk.name": "effect",
      },
      scope: { name: "t3code-web", attributes: {} },
      events: [],
      links: [],
      status: { code: "0" },
    };

    const effectRecord: EffectTraceRecord = {
      type: "effect-span",
      name: "server.op",
      kind: "internal",
      traceId: "trace-2",
      spanId: "span-2",
      sampled: true,
      startTimeUnixNano: "1000000",
      endTimeUnixNano: "2000000",
      durationMs: 1,
      attributes: {},
      events: [],
      links: [],
      exit: { _tag: "Success" },
    };

    yield* collector.record([otlpRecord, effectRecord]);

    assert.strictEqual(pushed.length, 2);
    assert.deepStrictEqual((pushed[0] as OtlpTraceRecord).resourceAttributes, {
      "service.name": "t3code-web",
      "service.version": "0.1.12",
      "service.instance.id": "instance-1",
      "t3code.client.surface": "desktop",
      "t3code.release.channel": "nightly",
      "browser.mobile": false,
    });
    assert.strictEqual(pushed[1], effectRecord);
  }),
);

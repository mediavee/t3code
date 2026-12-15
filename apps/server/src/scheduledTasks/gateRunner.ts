import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { scrubInternalEnv } from "../process/internalEnv.ts";
import * as ProcessRunner from "../processRunner.ts";

/** Kept per stream (stdout's head, stderr's tail); the prompt keeps far less. */
const GATE_OUTPUT_LIMIT_BYTES = 64 * 1024;

export interface GateRunInput {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
}

export type GateRun =
  | {
      readonly _tag: "Exited";
      readonly code: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly _tag: "TimedOut" }
  | { readonly _tag: "SpawnFailed"; readonly message: string };

/** Runs a scheduled task's gate command; interrupting the run kills its process group. */
export class ScheduledTaskGateRunner extends Context.Service<
  ScheduledTaskGateRunner,
  { readonly run: (input: GateRunInput) => Effect.Effect<GateRun> }
>()("t3/scheduledTasks/gateRunner/ScheduledTaskGateRunner") {}

/** Undefined values remove the key from the inherited environment. */
const gateEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const scrubbed = scrubInternalEnv(env);
  return Object.fromEntries(Object.keys(env).map((key) => [key, scrubbed[key]]));
};

/** Keeps the last `limit` bytes of a stream, which is where a failing command explains itself. */
const makeTail = (limit: number) => {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  return {
    push: (chunk: Uint8Array) => {
      chunks.push(chunk);
      bytes += chunk.byteLength;
      while (chunks.length > 1 && bytes - chunks[0]!.byteLength >= limit) {
        bytes -= chunks.shift()!.byteLength;
      }
    },
    text: () => {
      const buffer = Buffer.concat(chunks, bytes);
      let start = Math.max(0, buffer.byteLength - limit);
      // Skip UTF-8 continuation bytes so the cut never lands inside a character.
      while (start < buffer.byteLength && (buffer[start]! & 0xc0) === 0x80) start++;
      return buffer.subarray(start).toString("utf8");
    },
  };
};

const shellCommand = (command: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) =>
  platform === "win32"
    ? { command: env.ComSpec ?? "cmd.exe", args: ["/d", "/c", command] }
    : { command: "/bin/sh", args: ["-c", command] };

export const make = Effect.fn("ScheduledTaskGateRunner.make")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.make().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  const run = Effect.fn("ScheduledTaskGateRunner.run")(function* (input: GateRunInput) {
    const env = yield* HostProcess.Environment;
    const stderr = makeTail(GATE_OUTPUT_LIMIT_BYTES);
    const output = yield* runner
      .run({
        ...shellCommand(input.command, platform, env),
        cwd: input.cwd,
        env: gateEnvironment(env),
        timeout: `${input.timeoutMs} millis`,
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: GATE_OUTPUT_LIMIT_BYTES,
        outputMode: "truncate",
        onStderrChunk: stderr.push,
      })
      .pipe(Effect.result);
    if (output._tag === "Failure") {
      return {
        _tag: "SpawnFailed",
        message:
          output.failure._tag === "ProcessSpawnError"
            ? `Could not start the gate command in ${input.cwd}.`
            : "Could not read the gate command's output.",
      } satisfies GateRun;
    }
    if (output.success.timedOut) return { _tag: "TimedOut" } satisfies GateRun;
    if (output.success.code === null) {
      return {
        _tag: "SpawnFailed",
        message: "The gate command was stopped by a signal.",
      } satisfies GateRun;
    }
    return {
      _tag: "Exited",
      code: output.success.code,
      stdout: output.success.stdout,
      stderr: stderr.text(),
    } satisfies GateRun;
  });
  return ScheduledTaskGateRunner.of({ run });
});

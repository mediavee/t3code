// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type { IsoDateTime } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";

import * as ForkHubDatabase from "../forkHub/ForkHubDatabase.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GateRunner from "../scheduledTasks/gateRunner.ts";
import { isMissedFixedTimeRun, nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { BotService, decodeBotRoutineRow, type BotRoutineRow } from "./BotService.ts";

const SCHEDULER_POLL_INTERVAL = Duration.seconds(15);
const DEFAULT_GATE_TIMEOUT_MS = 30_000;

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

/**
 * Background scheduler for `bot_routines` stored in `fork-hub.sqlite`.
 * Runs completely isolated from upstream `scheduled_tasks` (`statev2.sqlite`).
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const db = yield* ForkHubDatabase.ForkHubDatabase;
    const bots = yield* BotService;
    const providedGateRunner = yield* Effect.serviceOption(GateRunner.ScheduledTaskGateRunner);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const gateRunner = Option.isSome(providedGateRunner)
      ? providedGateRunner.value
      : yield* GateRunner.make(spawner);
    const projectStore = yield* ProjectStore.ProjectStoreV2;

    const tick = Effect.fn("BotRoutineScheduler.tick")(function* () {
      const now = DateTime.nowUnsafe();
      const nowIso = DateTime.formatIso(now);
      const dueRows = yield* db.sql<BotRoutineRow>`
        SELECT r.*
        FROM bot_routines r
        INNER JOIN bots b ON b.id = r.bot_id
        WHERE r.enabled = 1
          AND b.archived_at IS NULL
          AND r.next_run_at IS NOT NULL
          AND r.next_run_at <= ${nowIso}
        ORDER BY r.next_run_at ASC
        LIMIT 10
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotRoutineRow>));

      for (const row of dueRows) {
        const routine = decodeBotRoutineRow(row);
        if (routine === null || routine.nextRunAt === null) continue;
        const dueAt = DateTime.make(routine.nextRunAt);
        if (Option.isSome(dueAt) && isMissedFixedTimeRun(routine.schedule, dueAt.value, now)) {
          const next = nextScheduledRunAt(routine.schedule, now);
          yield* bots
            .recordRoutineGateOutcome({
              routineId: routine.id,
              nextRunAt: next === null ? null : (DateTime.formatIso(next) as IsoDateTime),
              gateHash: row.last_gate_hash,
              gateResult: "skipped",
              gateError: null,
            })
            .pipe(Effect.ignore);
          continue;
        }

        let gateHash: string | null = row.last_gate_hash;
        let gateOutput: string | undefined;
        if (routine.gate !== undefined) {
          const bot = yield* bots.get(routine.botId).pipe(Effect.orElseSucceed(() => null));
          if (bot === null || bot.archivedAt !== null) continue;
          const projectOpt = yield* projectStore
            .get(bot.homeProjectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          const cwd = Option.isSome(projectOpt) ? projectOpt.value.workspaceRoot : process.cwd();
          const gateRun = yield* gateRunner.run({
            command: routine.gate.command,
            cwd,
            timeoutMs: routine.gate.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
          });
          const next = nextScheduledRunAt(routine.schedule, now);
          const nextIso = next === null ? null : (DateTime.formatIso(next) as IsoDateTime);
          if (gateRun._tag === "TimedOut" || gateRun._tag === "SpawnFailed") {
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                nextRunAt: nextIso,
                gateHash,
                gateResult: "error",
                gateError:
                  gateRun._tag === "TimedOut" ? "Gate command timed out." : gateRun.message,
              })
              .pipe(Effect.ignore);
            continue;
          }
          if (gateRun.code !== 0) {
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                nextRunAt: nextIso,
                gateHash,
                gateResult: "skipped",
                gateError: null,
              })
              .pipe(Effect.ignore);
            continue;
          }
          const nextHash = sha256Hex(gateRun.stdout);
          gateHash = nextHash;
          gateOutput = gateRun.stdout;
        }

        yield* bots.executeScheduledRoutine(routine, { gateHash, gateOutput }).pipe(
          Effect.catch((error) => {
            const next = nextScheduledRunAt(routine.schedule, now);
            return bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                nextRunAt: next === null ? null : (DateTime.formatIso(next) as IsoDateTime),
                gateHash,
                gateResult: "error",
                gateError: error.message,
              })
              .pipe(Effect.ignore);
          }),
        );
      }
    });

    yield* Effect.forkScoped(
      tick().pipe(
        Effect.repeat(Schedule.spaced(SCHEDULER_POLL_INTERVAL)),
        Effect.catchCause((cause) =>
          Effect.logWarning("BotRoutineScheduler tick stopped unexpectedly", { cause }),
        ),
      ),
    );
  }),
);

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  managedPolicyDeniedMessage,
  SCHEDULED_TASK_GATE_SKIP_EXIT_CODE,
  type IsoDateTime,
} from "@t3tools/contracts";
import { isAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";

import * as ForkHubDatabase from "../forkHub/ForkHubDatabase.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as GateRunner from "../scheduledTasks/gateRunner.ts";
import { isMissedFixedTimeRun, nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { BotService, decodeBotRoutineRow, type BotRoutineRow } from "./BotService.ts";

const SCHEDULER_POLL_INTERVAL = Duration.seconds(15);
const DEFAULT_GATE_TIMEOUT_MS = 30_000;
const GATE_STDERR_TAIL_CHARS = 800;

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
    const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
    const gatePolicyOrganization = Option.isSome(managedPolicyOpt)
      ? ManagedPolicy.deniedBy(managedPolicyOpt.value, "taskGates")
      : undefined;
    const gatePolicyBlock =
      gatePolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(gatePolicyOrganization, "scheduled task gate commands");

    const claimOccurrence = Effect.fn("BotRoutineScheduler.claimOccurrence")(function* (
      routineId: string,
      dueIso: IsoDateTime,
      expectedUpdatedAt: IsoDateTime,
    ) {
      return yield* db.sql
        .withTransaction(
          Effect.gen(function* () {
            yield* db.sql`
              UPDATE bot_routines
              SET claimed_due_at = ${dueIso}
              WHERE id = ${routineId}
                AND enabled = 1
                AND next_run_at = ${dueIso}
                AND updated_at = ${expectedUpdatedAt}
                AND (claimed_due_at IS NULL OR claimed_due_at != ${dueIso})
            `;
            const rows = yield* db.sql<{ readonly changes: number }>`SELECT changes() AS changes`;
            return (rows[0]?.changes ?? 0) === 1;
          }),
        )
        .pipe(Effect.orElseSucceed(() => false));
    });

    const isRoutineUnchanged = (routineId: string, expectedUpdatedAt: IsoDateTime) =>
      db.sql<{ readonly enabled: number; readonly updated_at: string }>`
        SELECT enabled, updated_at FROM bot_routines WHERE id = ${routineId}
      `.pipe(
        Effect.map((rows) => {
          const current = rows[0];
          return (
            current !== undefined &&
            current.enabled === 1 &&
            current.updated_at === expectedUpdatedAt
          );
        }),
        Effect.orElseSucceed(() => false),
      );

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
          AND (r.claimed_due_at IS NULL OR r.claimed_due_at != r.next_run_at)
        ORDER BY r.next_run_at ASC
        LIMIT 10
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<BotRoutineRow>));

      for (const row of dueRows) {
        const routine = decodeBotRoutineRow(row);
        if (routine === null || routine.nextRunAt === null) continue;
        const dueIso = routine.nextRunAt;
        const expectedUpdatedAt = routine.updatedAt;
        const claimed = yield* claimOccurrence(routine.id, dueIso, expectedUpdatedAt);
        if (!claimed) continue;

        const dueAt = DateTime.make(dueIso);
        if (Option.isSome(dueAt) && isMissedFixedTimeRun(routine.schedule, dueAt.value, now)) {
          const next = nextScheduledRunAt(routine.schedule, now);
          yield* bots
            .recordRoutineGateOutcome({
              routineId: routine.id,
              expectedUpdatedAt,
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
          const next = nextScheduledRunAt(routine.schedule, now);
          const nextIso = next === null ? null : (DateTime.formatIso(next) as IsoDateTime);
          if (gatePolicyBlock !== undefined) {
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                expectedUpdatedAt,
                nextRunAt: nextIso,
                gateHash,
                gateResult: "blocked",
                gateError: gatePolicyBlock,
              })
              .pipe(Effect.ignore);
            continue;
          }

          const bot = yield* bots.get(routine.botId).pipe(Effect.orElseSucceed(() => null));
          if (bot === null || bot.archivedAt !== null) {
            yield* bots.releaseRoutineClaim(routine.id).pipe(Effect.ignore);
            continue;
          }
          const projectOpt = yield* projectStore
            .get(bot.homeProjectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          const requestedCwd = routine.gate.cwd;
          const cwd =
            requestedCwd !== undefined && isAbsolutePath(requestedCwd)
              ? requestedCwd
              : Option.isNone(projectOpt)
                ? null
                : requestedCwd === undefined
                  ? projectOpt.value.workspaceRoot
                  : resolveWorkspaceFilePath(requestedCwd, projectOpt.value.workspaceRoot);
          if (cwd === null) {
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                expectedUpdatedAt,
                nextRunAt: nextIso,
                gateHash,
                gateResult: "error",
                gateError: "The gate command has no folder: the bot's home project is gone.",
              })
              .pipe(Effect.ignore);
            continue;
          }

          const gateRun = yield* gateRunner.run({
            command: routine.gate.command,
            cwd,
            timeoutMs: routine.gate.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
          });
          if (!(yield* isRoutineUnchanged(routine.id, expectedUpdatedAt))) continue;

          if (gateRun._tag === "TimedOut" || gateRun._tag === "SpawnFailed") {
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                expectedUpdatedAt,
                nextRunAt: nextIso,
                gateHash,
                gateResult: "error",
                gateError:
                  gateRun._tag === "TimedOut" ? "Gate command timed out." : gateRun.message,
              })
              .pipe(Effect.ignore);
            continue;
          }
          if (gateRun.code === SCHEDULED_TASK_GATE_SKIP_EXIT_CODE) {
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                expectedUpdatedAt,
                nextRunAt: nextIso,
                gateHash,
                gateResult: "skipped",
                gateError: null,
              })
              .pipe(Effect.ignore);
            continue;
          }
          if (gateRun.code !== 0) {
            const tail = gateRun.stderr.trim().slice(-GATE_STDERR_TAIL_CHARS);
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                expectedUpdatedAt,
                nextRunAt: nextIso,
                gateHash,
                gateResult: "error",
                gateError: `The gate command exited with code ${gateRun.code}.${tail === "" ? "" : `\n${tail}`}`,
              })
              .pipe(Effect.ignore);
            continue;
          }
          const trimmedStdout = gateRun.stdout.trim();
          const nextHash = trimmedStdout.length === 0 ? null : sha256Hex(trimmedStdout);
          if (nextHash !== null && nextHash === row.last_gate_hash) {
            yield* bots
              .recordRoutineGateOutcome({
                routineId: routine.id,
                expectedUpdatedAt,
                nextRunAt: nextIso,
                gateHash: row.last_gate_hash,
                gateResult: "unchanged",
                gateError: null,
              })
              .pipe(Effect.ignore);
            continue;
          }
          gateHash = nextHash ?? row.last_gate_hash;
          gateOutput = gateRun.stdout;
        }

        if (!(yield* isRoutineUnchanged(routine.id, expectedUpdatedAt))) continue;

        yield* bots
          .executeScheduledRoutine(routine, {
            dueAt: dueIso,
            expectedUpdatedAt,
            gateHash,
            gateOutput,
          })
          .pipe(
            Effect.catch((error) => {
              const next = nextScheduledRunAt(routine.schedule, now);
              return bots
                .recordRoutineGateOutcome({
                  routineId: routine.id,
                  expectedUpdatedAt,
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

    // Clear any claims orphaned by a prior crash or restart before polling.
    yield* bots.releaseStaleRoutineClaims().pipe(Effect.ignore);

    yield* Effect.forkScoped(
      tick().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BotRoutineScheduler tick failed", { cause }),
        ),
        Effect.repeat(Schedule.spaced(SCHEDULER_POLL_INTERVAL)),
      ),
    );
  }),
);

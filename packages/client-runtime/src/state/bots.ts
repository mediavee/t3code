import {
  WS_METHODS,
  type BotId,
  type BotRecord,
  type BotRoutine,
  type BotSnapshot,
  type BotStreamEvent,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

export interface ScopedBotRecord {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
}

export const EMPTY_BOT_SNAPSHOT: BotSnapshot = {
  bots: [],
  routines: [],
  threadOwners: {},
};

function sortBots(bots: ReadonlyArray<BotRecord>): ReadonlyArray<BotRecord> {
  return [...bots].sort((left, right) => {
    const leftArchived = left.archivedAt === null ? 0 : 1;
    const rightArchived = right.archivedAt === null ? 0 : 1;
    if (leftArchived !== rightArchived) return leftArchived - rightArchived;
    return left.name.localeCompare(right.name);
  });
}

export function applyBotStreamEvent(
  current: BotSnapshot | undefined,
  event: BotStreamEvent,
): BotSnapshot {
  const base = current ?? EMPTY_BOT_SNAPSHOT;
  switch (event.type) {
    case "snapshot":
      return {
        bots: sortBots(event.snapshot.bots),
        routines: event.snapshot.routines,
        threadOwners: event.snapshot.threadOwners,
      };
    case "botUpserted": {
      const nextBots = sortBots([...base.bots.filter((bot) => bot.id !== event.bot.id), event.bot]);
      const nextOwners =
        event.bot.mainThreadId !== null
          ? { ...base.threadOwners, [event.bot.mainThreadId]: event.bot.id }
          : base.threadOwners;
      return { ...base, bots: nextBots, threadOwners: nextOwners };
    }
    case "botDeleted": {
      const nextOwners: Record<string, BotId> = {};
      for (const [threadId, ownerId] of Object.entries(base.threadOwners)) {
        if (ownerId !== event.botId) nextOwners[threadId] = ownerId;
      }
      return {
        bots: base.bots.filter((bot) => bot.id !== event.botId),
        routines: base.routines.filter((routine) => routine.botId !== event.botId),
        threadOwners: nextOwners,
      };
    }
    case "routineUpserted": {
      const nextRoutines: Array<BotRoutine> = [
        ...base.routines.filter((routine) => routine.id !== event.routine.id),
        event.routine,
      ];
      return { ...base, routines: nextRoutines };
    }
    case "routineDeleted":
      return {
        ...base,
        routines: base.routines.filter((routine) => routine.id !== event.routineId),
      };
    case "threadOwned":
      return {
        ...base,
        threadOwners: { ...base.threadOwners, [event.threadId]: event.botId },
      };
    case "documentChanged":
      return base;
  }
}

/** Neutral 1-2 character uppercase monogram for a bot row or badge. */
export function botMonogram(name: string, handle: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^[^a-zA-Z0-9]+/, ""))
    .filter((word) => word.length > 0);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  }
  const source = words[0] ?? handle;
  return source.slice(0, 2).toUpperCase();
}

interface BotStreamState {
  readonly snapshot: BotSnapshot;
  readonly documentVersions: Readonly<Record<string, number>>;
}

const EMPTY_BOT_STREAM_STATE: BotStreamState = {
  snapshot: EMPTY_BOT_SNAPSHOT,
  documentVersions: {},
};

export function createBotEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const liveState = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:bots:live",
    subscribe: () =>
      subscribe(WS_METHODS.botsSubscribe, {}).pipe(
        Stream.mapAccum(
          (): BotStreamState | undefined => undefined,
          (state, event) => {
            const base = state ?? EMPTY_BOT_STREAM_STATE;
            const nextSnapshot = applyBotStreamEvent(base.snapshot, event);
            const nextVersions =
              event.type === "documentChanged"
                ? {
                    ...base.documentVersions,
                    [event.botId]: (base.documentVersions[event.botId] ?? 0) + 1,
                  }
                : base.documentVersions;
            const next: BotStreamState = {
              snapshot: nextSnapshot,
              documentVersions: nextVersions,
            };
            return [next, [next]] as const;
          },
        ),
      ),
  });

  const snapshotValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): BotSnapshot => {
      const result = get(liveState({ environmentId, input: {} }));
      return Option.getOrElse(AsyncResult.value(result), () => EMPTY_BOT_STREAM_STATE).snapshot;
    }).pipe(Atom.withLabel(`environment-data:bots:snapshot:${environmentId}`)),
  );

  const documentVersionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): Readonly<Record<string, number>> => {
      const result = get(liveState({ environmentId, input: {} }));
      return Option.getOrElse(AsyncResult.value(result), () => EMPTY_BOT_STREAM_STATE)
        .documentVersions;
    }).pipe(Atom.withLabel(`environment-data:bots:doc-versions:${environmentId}`)),
  );

  const listDocuments = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:documents:list",
    tag: WS_METHODS.botsListDocuments,
  });

  const readDocument = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:documents:read",
    tag: WS_METHODS.botsReadDocument,
  });

  const listTemplates = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:bots:templates",
    tag: WS_METHODS.botsListTemplates,
  });

  return {
    liveSnapshot: liveState,
    snapshotValueAtom,
    documentVersionAtom,
    listDocuments,
    readDocument,
    listTemplates,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:create",
      tag: WS_METHODS.botsCreate,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:update",
      tag: WS_METHODS.botsUpdate,
    }),
    setArchived: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:set-archived",
      tag: WS_METHODS.botsSetArchived,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:delete",
      tag: WS_METHODS.botsDelete,
    }),
    ensureMainThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:ensure-main-thread",
      tag: WS_METHODS.botsEnsureMainThread,
    }),
    listDocumentsCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:list-documents",
      tag: WS_METHODS.botsListDocuments,
    }),
    readDocumentCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:read-document",
      tag: WS_METHODS.botsReadDocument,
    }),
    writeDocument: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:write-document",
      tag: WS_METHODS.botsWriteDocument,
    }),
    revertDocument: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:revert-document",
      tag: WS_METHODS.botsRevertDocument,
    }),
    deleteDocument: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:delete-document",
      tag: WS_METHODS.botsDeleteDocument,
    }),
    searchMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:search-memory",
      tag: WS_METHODS.botsSearchMemory,
    }),
    listRoutinesCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:list-routines",
      tag: WS_METHODS.botsListRoutines,
    }),
    upsertRoutine: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:upsert-routine",
      tag: WS_METHODS.botsUpsertRoutine,
    }),
    toggleRoutine: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:toggle-routine",
      tag: WS_METHODS.botsToggleRoutine,
    }),
    deleteRoutine: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:delete-routine",
      tag: WS_METHODS.botsDeleteRoutine,
    }),
    runPlaybook: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:run-playbook",
      tag: WS_METHODS.botsRunPlaybook,
    }),
    runRoutineNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:run-routine-now",
      tag: WS_METHODS.botsRunRoutineNow,
    }),
    dispatchMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:dispatch-message",
      tag: WS_METHODS.botsDispatchMessage,
    }),
    listTemplatesCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:list-templates",
      tag: WS_METHODS.botsListTemplates,
    }),
  };
}

export function findBotOwnerInSnapshot(
  snapshot: BotSnapshot,
  threadId: ThreadId,
): BotRecord | null {
  const ownerId = snapshot.threadOwners[threadId];
  if (ownerId === undefined) return null;
  return snapshot.bots.find((bot) => bot.id === ownerId) ?? null;
}

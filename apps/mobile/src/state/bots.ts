import { useAtomValue } from "@effect/atom-react";
import {
  createBotEnvironmentAtoms,
  EMPTY_BOT_SNAPSHOT,
  type ScopedBotRecord,
} from "@t3tools/client-runtime/state/bots";
import type { BotId, BotRoutine, BotSnapshot, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";

export const mobileBotEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

export const mobileBotSupportedEnvironmentIdsAtom = Atom.make(
  (get): ReadonlyArray<EnvironmentId> => {
    const configs = get(environmentServerConfigsAtom);
    const catalog = get(environmentCatalog.catalogValueAtom);
    const ids: Array<EnvironmentId> = [];
    for (const environmentId of catalog.entries.keys()) {
      const config = configs.get(environmentId);
      if (config?.environment.capabilities.forkHub?.bots !== undefined) {
        ids.push(environmentId);
      }
    }
    return ids;
  },
).pipe(Atom.withLabel("mobile-bot-supported-environment-ids"));

export const mobileBotSnapshotsByEnvironmentAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, BotSnapshot> => {
    const supported = get(mobileBotSupportedEnvironmentIdsAtom);
    const map = new Map<EnvironmentId, BotSnapshot>();
    for (const environmentId of supported) {
      map.set(environmentId, get(mobileBotEnvironment.snapshotValueAtom(environmentId)));
    }
    return map;
  },
).pipe(Atom.withLabel("mobile-bot-snapshots-by-environment"));

export const allMobileBotsAtom = Atom.make((get): ReadonlyArray<ScopedBotRecord> => {
  const snapshots = get(mobileBotSnapshotsByEnvironmentAtom);
  const result: Array<ScopedBotRecord> = [];
  for (const [environmentId, snapshot] of snapshots) {
    for (const bot of snapshot.bots) {
      result.push({ environmentId, bot });
    }
  }
  return result;
}).pipe(Atom.withLabel("mobile-all-scoped-bots"));

export function useAllMobileBots(): ReadonlyArray<ScopedBotRecord> {
  return useAtomValue(allMobileBotsAtom);
}

export function useMobileBotRoutines(
  environmentId: EnvironmentId | null,
  botId: BotId | null,
): ReadonlyArray<BotRoutine> {
  const snapshots = useAtomValue(mobileBotSnapshotsByEnvironmentAtom);
  if (!environmentId || !botId) return [];
  const snap = snapshots.get(environmentId) ?? EMPTY_BOT_SNAPSHOT;
  return snap.routines.filter((routine) => routine.botId === botId);
}

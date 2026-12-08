import { useAtomValue } from "@effect/atom-react";
import {
  createBotEnvironmentAtoms,
  EMPTY_BOT_SNAPSHOT,
  findBotOwnerInSnapshot,
  type ScopedBotRecord,
} from "@t3tools/client-runtime/state/bots";
import type {
  BotId,
  BotRecord,
  BotRoutine,
  BotSnapshot,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentCatalog } from "../connection/catalog";
import { environmentServerConfigsAtom } from "./server";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

export interface BotCreateDialogState {
  readonly open: boolean;
  readonly openDialog: () => void;
  readonly closeDialog: () => void;
  readonly setOpen: (open: boolean) => void;
}

export const useBotCreateDialogStore = create<BotCreateDialogState>((set) => ({
  open: false,
  openDialog: () => set({ open: true }),
  closeDialog: () => set({ open: false }),
  setOpen: (open) => set({ open }),
}));

export const botSupportedEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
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
}).pipe(Atom.withLabel("web-bot-supported-environment-ids"));

export const botSnapshotsByEnvironmentAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, BotSnapshot> => {
    const supported = get(botSupportedEnvironmentIdsAtom);
    const map = new Map<EnvironmentId, BotSnapshot>();
    for (const environmentId of supported) {
      map.set(environmentId, get(botEnvironment.snapshotValueAtom(environmentId)));
    }
    return map;
  },
).pipe(Atom.withLabel("web-bot-snapshots-by-environment"));

export const allScopedBotsAtom = Atom.make((get): ReadonlyArray<ScopedBotRecord> => {
  const snapshots = get(botSnapshotsByEnvironmentAtom);
  const result: Array<ScopedBotRecord> = [];
  for (const [environmentId, snapshot] of snapshots) {
    for (const bot of snapshot.bots) {
      result.push({ environmentId, bot });
    }
  }
  return result;
}).pipe(Atom.withLabel("web-all-scoped-bots"));

export function useBotSupportedEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(botSupportedEnvironmentIdsAtom);
}

export function useAllBots(): ReadonlyArray<ScopedBotRecord> {
  return useAtomValue(allScopedBotsAtom);
}

export function useBotSnapshots(): ReadonlyMap<EnvironmentId, BotSnapshot> {
  return useAtomValue(botSnapshotsByEnvironmentAtom);
}

export function useBot(
  environmentId: EnvironmentId | null | undefined,
  botId: BotId | null | undefined,
): BotRecord | null {
  const snapshots = useBotSnapshots();
  if (!environmentId || !botId) return null;
  const snapshot = snapshots.get(environmentId) ?? EMPTY_BOT_SNAPSHOT;
  return snapshot.bots.find((bot) => bot.id === botId) ?? null;
}

export function useBotRoutines(
  environmentId: EnvironmentId | null | undefined,
  botId: BotId | null | undefined,
): ReadonlyArray<BotRoutine> {
  const snapshots = useBotSnapshots();
  if (!environmentId || !botId) return [];
  const snapshot = snapshots.get(environmentId) ?? EMPTY_BOT_SNAPSHOT;
  return snapshot.routines.filter((routine) => routine.botId === botId);
}

export function useBotForThread(ref: ScopedThreadRef | null | undefined): BotRecord | null {
  const snapshots = useBotSnapshots();
  if (!ref) return null;
  const snapshot = snapshots.get(ref.environmentId);
  if (!snapshot) return null;
  return findBotOwnerInSnapshot(snapshot, ref.threadId);
}

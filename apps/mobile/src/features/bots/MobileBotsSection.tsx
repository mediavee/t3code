import { useAtomValue } from "@effect/atom-react";
import { classifyThreadForBoard } from "@t3tools/client-runtime/state/board-lanes";
import { botMonogram, type ScopedBotRecord } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import {
  mobileBotEnvironment,
  mobileBotSnapshotsByEnvironmentAtom,
  useAllMobileBots,
} from "../../state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import type { OpenThread } from "../home/HostPressurePill";
import { BotInspectorSheet } from "./BotInspectorSheet";

export function MobileBotsSection({
  environments,
  selectedEnvironmentId,
  threads,
  onOpenThread,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const allBots = useAllMobileBots();
  const snapshots = useAtomValue(mobileBotSnapshotsByEnvironmentAtom);
  const ensureMainThread = useAtomCommand(mobileBotEnvironment.ensureMainThread, {
    label: "Ensure bot main thread",
  });
  const [expanded, setExpanded] = useState(true);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [inspected, setInspected] = useState<ScopedBotRecord | null>(null);

  const envLabelById = new Map(environments.map((env) => [env.environmentId, env.label]));
  const showEnvironment = selectedEnvironmentId === null && environments.length > 1;
  const scopedBots =
    selectedEnvironmentId === null
      ? allBots
      : allBots.filter(({ environmentId }) => environmentId === selectedEnvironmentId);
  const compareScopedBots = (left: ScopedBotRecord, right: ScopedBotRecord): number => {
    const byName = left.bot.name.localeCompare(right.bot.name);
    if (byName !== 0) return byName;
    const leftEnv = envLabelById.get(left.environmentId) ?? left.environmentId;
    const rightEnv = envLabelById.get(right.environmentId) ?? right.environmentId;
    return leftEnv.localeCompare(rightEnv);
  };

  const activeBots = scopedBots
    .filter(({ bot }) => bot.archivedAt === null)
    .sort(compareScopedBots);
  const archivedBots = scopedBots
    .filter(({ bot }) => bot.archivedAt !== null)
    .sort(compareScopedBots);
  if (scopedBots.length === 0) return null;

  const needsYouByBotKey = new Map<string, number>();
  const runningByBotKey = new Map<string, boolean>();
  for (const thread of threads) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    const ownerId = snapshots.get(thread.environmentId)?.threadOwners[thread.id];
    if (!ownerId) continue;
    const key = `${thread.environmentId}:${ownerId}`;
    const { lane } = classifyThreadForBoard({
      ...thread,
      ref: { environmentId: thread.environmentId, threadId: thread.id },
    });
    if (lane === "needs_you") {
      needsYouByBotKey.set(key, (needsYouByBotKey.get(key) ?? 0) + 1);
    } else if (lane === "working") {
      runningByBotKey.set(key, true);
    }
  }

  const openBotThread = async (entry: ScopedBotRecord) => {
    // Always verify/recover the main thread through ensureMainThread so a deleted thread never strands the user.
    const ensured = await ensureMainThread({
      environmentId: entry.environmentId,
      input: { botId: entry.bot.id },
    });
    if (ensured._tag === "Success") {
      onOpenThread({ environmentId: entry.environmentId, threadId: ensured.value.threadId });
    } else if (entry.bot.mainThreadId !== null) {
      onOpenThread({ environmentId: entry.environmentId, threadId: entry.bot.mainThreadId });
    }
  };

  const liveInspected =
    inspected === null
      ? null
      : (allBots.find(
          (entry) =>
            entry.environmentId === inspected.environmentId && entry.bot.id === inspected.bot.id,
        ) ?? null);

  return (
    <View className="mx-3 mb-2">
      <Pressable
        onPress={() => setExpanded((prev) => !prev)}
        className="flex-row items-center justify-between px-1 py-1.5"
      >
        <Text className="text-xs font-semibold uppercase tracking-wide text-foreground-muted">
          {gt`Bots (${{ count: activeBots.length }})`}
        </Text>
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="text-foreground-muted"
        />
      </Pressable>

      {expanded ? (
        <View className="gap-1.5">
          {activeBots.length > 0 ? (
            <View className="overflow-hidden rounded-xl border border-border bg-surface">
              {activeBots.map((entry, index) => {
                const key = `${entry.environmentId}:${entry.bot.id}`;
                const envLabel = showEnvironment
                  ? (envLabelById.get(entry.environmentId) ?? null)
                  : null;
                const needsYou = needsYouByBotKey.get(key) ?? 0;
                const isRunning = runningByBotKey.get(key) === true;
                return (
                  <View
                    key={key}
                    className={
                      index > 0
                        ? "flex-row items-center border-t border-border px-3 py-2.5"
                        : "flex-row items-center px-3 py-2.5"
                    }
                  >
                    <Pressable
                      onPress={() => void openBotThread(entry)}
                      className="flex-1 flex-row items-center gap-2.5"
                    >
                      <View className="h-6 w-6 items-center justify-center rounded-md bg-surface-elevated">
                        <Text className="text-2xs font-semibold text-foreground">
                          {botMonogram(entry.bot.name, entry.bot.handle)}
                        </Text>
                      </View>
                      <View className="min-w-0 flex-1">
                        <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                          {entry.bot.name}
                        </Text>
                        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                          @{entry.bot.handle}
                          {envLabel ? ` · ${envLabel}` : ""}
                        </Text>
                      </View>
                      {needsYou > 0 ? (
                        <View className="rounded-full bg-warning/15 px-1.5 py-0.5">
                          <Text className="text-2xs font-semibold text-warning">{needsYou}</Text>
                        </View>
                      ) : isRunning ? (
                        <View className="h-2 w-2 rounded-full bg-primary" />
                      ) : null}
                    </Pressable>
                    <Pressable
                      accessibilityLabel={gt`Inspect ${{ name: entry.bot.name }}`}
                      onPress={() => setInspected(entry)}
                      className="p-1.5"
                    >
                      <SymbolView
                        name="info.circle"
                        size={16}
                        tintColorClassName="text-foreground-muted"
                      />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          ) : null}

          {archivedBots.length > 0 ? (
            <View>
              <Pressable
                onPress={() => setArchivedExpanded((prev) => !prev)}
                className="flex-row items-center justify-between px-1 py-1"
              >
                <Text className="text-2xs font-medium text-foreground-muted">
                  {gt`Archived (${{ count: archivedBots.length }})`}
                </Text>
                <SymbolView
                  name={archivedExpanded ? "chevron.down" : "chevron.right"}
                  size={10}
                  tintColorClassName="text-foreground-muted"
                />
              </Pressable>
              {archivedExpanded ? (
                <View className="overflow-hidden rounded-xl border border-border bg-surface opacity-80">
                  {archivedBots.map((entry, index) => {
                    const envLabel = showEnvironment
                      ? (envLabelById.get(entry.environmentId) ?? null)
                      : null;
                    return (
                      <View
                        key={`${entry.environmentId}:${entry.bot.id}`}
                        className={
                          index > 0
                            ? "flex-row items-center border-t border-border px-3 py-2"
                            : "flex-row items-center px-3 py-2"
                        }
                      >
                        <Pressable
                          onPress={() => setInspected(entry)}
                          className="flex-1 flex-row items-center gap-2.5"
                        >
                          <View className="h-6 w-6 items-center justify-center rounded-md bg-surface-elevated">
                            <Text className="text-2xs font-semibold text-foreground-muted">
                              {botMonogram(entry.bot.name, entry.bot.handle)}
                            </Text>
                          </View>
                          <View className="min-w-0 flex-1">
                            <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                              {entry.bot.name}
                            </Text>
                            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                              @{entry.bot.handle}
                              {envLabel ? ` · ${envLabel}` : ""}
                            </Text>
                          </View>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {liveInspected !== null ? (
        <BotInspectorSheet
          visible
          environmentId={liveInspected.environmentId}
          environmentLabel={
            environments.length > 1 ? (envLabelById.get(liveInspected.environmentId) ?? null) : null
          }
          bot={liveInspected.bot}
          onClose={() => setInspected(null)}
          onOpenThread={onOpenThread}
        />
      ) : null}
    </View>
  );
}

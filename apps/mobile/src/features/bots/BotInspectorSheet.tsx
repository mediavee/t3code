import type {
  BotDocument,
  BotDocumentPath,
  BotDocumentRef,
  BotRecord,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, Switch, Text, TextInput, View } from "react-native";

import { mobileBotEnvironment, useMobileBotRoutines } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import type { OpenThread } from "../home/HostPressurePill";

type SheetTab = "memory" | "playbooks" | "settings";

export function BotInspectorSheet({
  visible,
  environmentId,
  environmentLabel,
  bot,
  onClose,
  onOpenThread,
}: {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly bot: BotRecord | null;
  readonly onClose: () => void;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<SheetTab>("memory");
  const routines = useMobileBotRoutines(environmentId, bot?.id ?? null);

  const listDocs = useAtomCommand(mobileBotEnvironment.listDocumentsCommand, {
    label: "List bot documents",
  });
  const readDoc = useAtomCommand(mobileBotEnvironment.readDocumentCommand, {
    label: "Read bot document",
  });
  const writeDoc = useAtomCommand(mobileBotEnvironment.writeDocument, {
    label: "Write bot document",
  });
  const revertDoc = useAtomCommand(mobileBotEnvironment.revertDocument, {
    label: "Revert bot document",
  });
  const runPlaybook = useAtomCommand(mobileBotEnvironment.runPlaybook, {
    label: "Run playbook",
  });
  const toggleRoutine = useAtomCommand(mobileBotEnvironment.toggleRoutine, {
    label: "Toggle routine",
  });
  const setArchived = useAtomCommand(mobileBotEnvironment.setArchived, {
    label: "Archive bot",
  });
  const ensureMainThread = useAtomCommand(mobileBotEnvironment.ensureMainThread, {
    label: "Ensure bot main thread",
  });

  const [docs, setDocs] = useState<ReadonlyArray<BotDocumentRef>>([]);
  const [selectedPath, setSelectedPath] = useState<BotDocumentPath>("SOUL.md" as BotDocumentPath);
  const [activeDoc, setActiveDoc] = useState<BotDocument | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const dirtyRef = useRef(false);
  const botId = bot?.id ?? null;
  const isDirty =
    activeDoc !== null && activeDoc.path === selectedPath && draft !== activeDoc.content;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps ref snapshot of dirty state for async doc reload guard.
  useEffect(() => {
    dirtyRef.current = isDirty;
  }, [isDirty]);

  const loadDoc = async (targetBotId: BotRecord["id"], path: BotDocumentPath) => {
    setSelectedPath(path);
    const res = await readDoc({ environmentId, input: { botId: targetBotId, path } });
    const loaded = res._tag === "Success" ? res.value : null;
    setActiveDoc(loaded);
    setDraft(loaded?.content ?? "");
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads bot docs when opening the sheet or switching bot; keyed on botId so live stream updates never clobber user edits.
  useEffect(() => {
    if (!visible || botId === null) return;
    let active = true;
    const defaultPath = "SOUL.md" as BotDocumentPath;
    void listDocs({ environmentId, input: { botId } }).then((res) => {
      if (active && res._tag === "Success") setDocs(res.value);
    });
    void readDoc({ environmentId, input: { botId, path: defaultPath } }).then((res) => {
      if (!active || dirtyRef.current) return;
      const loaded = res._tag === "Success" ? res.value : null;
      setSelectedPath(defaultPath);
      setActiveDoc(loaded);
      setDraft(loaded?.content ?? "");
    });
    return () => {
      active = false;
    };
  }, [visible, environmentId, botId, listDocs, readDoc]);

  if (!bot) return null;

  const memoryDocs = docs.filter((doc) => doc.kind !== "playbook");
  const playbooks = docs.filter((doc) => doc.kind === "playbook");

  const handleSave = async () => {
    setSaving(true);
    const res = await writeDoc({
      environmentId,
      input: {
        botId: bot.id,
        path: selectedPath,
        content: draft,
        ...(activeDoc ? { expectedRevision: activeDoc.revision } : {}),
      },
    });
    if (res._tag === "Success") {
      setActiveDoc(res.value);
      setDraft(res.value.content);
    }
    setSaving(false);
  };

  const handleRevert = async () => {
    const res = await revertDoc({
      environmentId,
      input: { botId: bot.id, path: selectedPath },
    });
    if (res._tag === "Success") {
      setActiveDoc(res.value);
      setDraft(res.value.content);
    }
  };

  const handleOpenChat = async () => {
    if (bot.mainThreadId !== null) {
      onClose();
      onOpenThread({ environmentId, threadId: bot.mainThreadId });
      return;
    }
    const ensured = await ensureMainThread({ environmentId, input: { botId: bot.id } });
    if (ensured._tag === "Success") {
      onClose();
      onOpenThread({ environmentId, threadId: ensured.value.threadId });
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View className="flex-1 bg-background">
        <View className="flex-row items-center justify-between border-b border-border px-4 py-3">
          <View className="min-w-0 flex-1 pr-3">
            <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
              {bot.name}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              @{bot.handle}
              {environmentLabel ? ` · ${environmentLabel}` : ""}
            </Text>
          </View>
          <View className="flex-row items-center gap-3">
            <Pressable onPress={() => void handleOpenChat()}>
              <Text className="text-sm font-medium text-primary">{gt`Chat`}</Text>
            </Pressable>
            <Pressable onPress={onClose}>
              <Text className="text-sm font-medium text-foreground-muted">{gt`Done`}</Text>
            </Pressable>
          </View>
        </View>

        <View className="flex-row gap-2 border-b border-border px-4 py-2">
          {(
            [
              { id: "memory", label: gt`Memory` },
              { id: "playbooks", label: gt`Playbooks` },
              { id: "settings", label: gt`Settings` },
            ] as const
          ).map((item) => (
            <Pressable
              key={item.id}
              onPress={() => setTab(item.id)}
              className={
                tab === item.id
                  ? "flex-1 items-center rounded-lg bg-surface-elevated py-1.5"
                  : "flex-1 items-center rounded-lg py-1.5"
              }
            >
              <Text
                className={
                  tab === item.id
                    ? "text-xs font-semibold text-foreground"
                    : "text-xs font-medium text-foreground-muted"
                }
              >
                {item.label}
              </Text>
            </Pressable>
          ))}
        </View>

        <ScrollView className="flex-1 px-4 py-3" keyboardShouldPersistTaps="handled">
          {tab === "memory" ? (
            <View className="gap-3">
              <Text className="text-xs text-foreground-muted">
                {bot.memoryProvider.kind === "hindsight"
                  ? gt`Memory backend: Hindsight (${{ bank: bot.memoryProvider.bankId }})`
                  : gt`Memory backend: Built-in SQLite + FTS5`}
              </Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View className="flex-row gap-1.5">
                  {memoryDocs.map((doc) => (
                    <Pressable
                      key={doc.path}
                      onPress={() => void loadDoc(bot.id, doc.path)}
                      className={
                        selectedPath === doc.path
                          ? "rounded-md border border-foreground/30 bg-surface-elevated px-2.5 py-1"
                          : "rounded-md border border-border px-2.5 py-1"
                      }
                    >
                      <Text className="text-xs text-foreground">{doc.path}</Text>
                    </Pressable>
                  ))}
                </View>
              </ScrollView>

              <TextInput
                multiline
                value={draft}
                onChangeText={setDraft}
                textAlignVertical="top"
                className="min-h-56 rounded-lg border border-border bg-surface p-3 text-sm text-foreground"
              />

              <View className="flex-row items-center justify-between">
                {activeDoc?.hasPreviousContent ? (
                  <Pressable
                    onPress={() => void handleRevert()}
                    className="rounded-lg border border-border px-3 py-2"
                  >
                    <Text className="text-xs font-medium text-foreground">{gt`Revert`}</Text>
                  </Pressable>
                ) : (
                  <View />
                )}
                <Pressable
                  disabled={saving}
                  onPress={() => void handleSave()}
                  className="rounded-lg bg-foreground px-4 py-2"
                >
                  <Text className="text-xs font-semibold text-background">
                    {saving ? gt`Saving…` : gt`Save`}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : tab === "playbooks" ? (
            <View className="gap-4">
              <View className="gap-2">
                <Text className="text-xs font-semibold text-foreground-muted">{gt`Playbooks`}</Text>
                {playbooks.length === 0 ? (
                  <Text className="text-xs text-foreground-muted">{gt`No playbooks yet.`}</Text>
                ) : (
                  playbooks.map((doc) => (
                    <View
                      key={doc.path}
                      className="flex-row items-center justify-between rounded-lg border border-border px-3 py-2.5"
                    >
                      <View className="min-w-0 flex-1 pr-2">
                        <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                          {doc.title}
                        </Text>
                        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                          {doc.path}
                        </Text>
                      </View>
                      <Pressable
                        disabled={bot.archivedAt !== null}
                        onPress={() => {
                          void runPlaybook({
                            environmentId,
                            input: { botId: bot.id, playbookPath: doc.path },
                          }).then((res) => {
                            if (res._tag === "Success") {
                              onClose();
                              onOpenThread({ environmentId, threadId: res.value.threadId });
                            }
                          });
                        }}
                        className="rounded-md border border-border px-3 py-1.5"
                      >
                        <Text className="text-xs font-medium text-foreground">{gt`Run`}</Text>
                      </Pressable>
                    </View>
                  ))
                )}
              </View>

              <View className="gap-2">
                <Text className="text-xs font-semibold text-foreground-muted">
                  {gt`Scheduled routines`}
                </Text>
                {routines.length === 0 ? (
                  <Text className="text-xs text-foreground-muted">{gt`No routines scheduled.`}</Text>
                ) : (
                  routines.map((routine) => (
                    <View
                      key={routine.id}
                      className="flex-row items-center justify-between rounded-lg border border-border px-3 py-2.5"
                    >
                      <View className="min-w-0 flex-1 pr-2">
                        <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                          {routine.name}
                        </Text>
                        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                          {routine.playbookPath}
                        </Text>
                      </View>
                      <Switch
                        value={routine.enabled}
                        onValueChange={(value) => {
                          void toggleRoutine({
                            environmentId,
                            input: { routineId: routine.id, enabled: value },
                          });
                        }}
                      />
                    </View>
                  ))
                )}
              </View>
            </View>
          ) : (
            <View className="gap-3">
              <View className="rounded-lg border border-border p-3">
                <Text className="text-xs text-foreground-muted">
                  {gt`Runs today: ${{ used: bot.runsToday }} / ${{ cap: bot.maxRunsPerDay }}`}
                </Text>
                <Text className="mt-1 text-xs text-foreground-muted">
                  {gt`Runtime mode: ${{ mode: bot.runtimeMode }}`}
                </Text>
              </View>
              <Pressable
                onPress={() => {
                  void setArchived({
                    environmentId,
                    input: { botId: bot.id, archived: bot.archivedAt === null },
                  });
                }}
                className="items-center rounded-lg border border-border py-2.5"
              >
                <Text className="text-sm font-medium text-foreground">
                  {bot.archivedAt === null ? gt`Archive bot` : gt`Restore bot`}
                </Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

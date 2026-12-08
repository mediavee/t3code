import type {
  BotDocument,
  BotDocumentPath,
  BotDocumentRef,
  BotMemoryProviderConfig,
  BotMemorySearchHit,
  BotRecord,
  EnvironmentId,
  RuntimeMode,
  ScheduledTaskSchedule,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { requestConfirmDialog } from "../../confirmDialog";
import { cn } from "../../lib/utils";
import { botEnvironment, useBotDocumentVersion, useBotRoutines } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

type InspectorTab = "memory" | "playbooks" | "settings";

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? err.message : String(err);
}

function slugifyFile(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60);
}

export function BotInspectorPanel({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<InspectorTab>("memory");

  return (
    <aside
      aria-label={gt`Bot inspector`}
      className="flex h-full w-96 shrink-0 flex-col border-l border-border bg-background"
    >
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5 select-none">
        {(
          [
            { id: "memory", label: gt`Memory` },
            { id: "playbooks", label: gt`Playbooks` },
            { id: "settings", label: gt`Settings` },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={cn(
              "flex-1 cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
              tab === item.id
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {tab === "memory" ? (
          <BotMemoryTab environmentId={environmentId} bot={bot} />
        ) : tab === "playbooks" ? (
          <BotPlaybooksTab environmentId={environmentId} bot={bot} />
        ) : (
          <BotSettingsTab environmentId={environmentId} bot={bot} />
        )}
      </div>
    </aside>
  );
}

function BotMemoryTab({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
}) {
  const gt = useGT();
  const listDocs = useAtomCommand(botEnvironment.listDocumentsCommand, {
    label: "List bot documents",
  });
  const readDoc = useAtomCommand(botEnvironment.readDocumentCommand, {
    label: "Read bot document",
  });
  const writeDoc = useAtomCommand(botEnvironment.writeDocument, { label: "Save bot document" });
  const revertDoc = useAtomCommand(botEnvironment.revertDocument, { label: "Revert bot document" });
  const deleteDoc = useAtomCommand(botEnvironment.deleteDocument, { label: "Delete bot document" });
  const searchMem = useAtomCommand(botEnvironment.searchMemory, { label: "Search bot memory" });

  const documentVersion = useBotDocumentVersion(environmentId, bot.id);
  const [docs, setDocs] = useState<ReadonlyArray<BotDocumentRef>>([]);
  const [selectedPath, setSelectedPath] = useState<BotDocumentPath>("SOUL.md" as BotDocumentPath);
  const [activeDoc, setActiveDoc] = useState<BotDocument | null>(null);
  const [draft, setDraft] = useState("");
  const [loadingDoc, setLoadingDoc] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [externallyUpdated, setExternallyUpdated] = useState(false);
  const [saving, setSaving] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<ReadonlyArray<BotMemorySearchHit> | null>(null);
  const [newTopicName, setNewTopicName] = useState("");
  const [addingTopic, setAddingTopic] = useState(false);
  const loadRequestIdRef = useRef(0);
  const selectedPathRef = useRef<BotDocumentPath>("SOUL.md" as BotDocumentPath);
  const dirtyRef = useRef(false);

  const dirty =
    activeDoc !== null && activeDoc.path === selectedPath && draft !== activeDoc.content;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps ref snapshots of current path and dirty state for async stream refresh handlers.
  useEffect(() => {
    dirtyRef.current = dirty;
    selectedPathRef.current = selectedPath;
  }, [dirty, selectedPath]);

  const reloadList = async () => {
    const res = await listDocs({ environmentId, input: { botId: bot.id } });
    if (res._tag === "Success") setDocs(res.value.filter((doc) => doc.kind !== "playbook"));
  };

  const loadDocument = async (path: BotDocumentPath) => {
    const requestId = loadRequestIdRef.current + 1;
    loadRequestIdRef.current = requestId;
    setSelectedPath(path);
    setLoadingDoc(true);
    setLoadError(null);
    setExternallyUpdated(false);
    const res = await readDoc({ environmentId, input: { botId: bot.id, path } });
    if (loadRequestIdRef.current !== requestId) return;
    setLoadingDoc(false);
    if (res._tag === "Failure") {
      setActiveDoc(null);
      setLoadError(failureMessage(res));
      return;
    }
    const loaded = res.value;
    setActiveDoc(loaded);
    setDraft(loaded?.content ?? "");
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads initial bot memory documents on mount.
  useEffect(() => {
    let active = true;
    const defaultPath = "SOUL.md" as BotDocumentPath;
    const requestId = loadRequestIdRef.current + 1;
    loadRequestIdRef.current = requestId;
    void listDocs({ environmentId, input: { botId: bot.id } }).then((res) => {
      if (active && res._tag === "Success") {
        setDocs(res.value.filter((doc) => doc.kind !== "playbook"));
      }
    });
    void readDoc({ environmentId, input: { botId: bot.id, path: defaultPath } }).then((res) => {
      if (!active || loadRequestIdRef.current !== requestId) return;
      setLoadingDoc(false);
      if (res._tag === "Failure") {
        setActiveDoc(null);
        setLoadError(failureMessage(res));
        return;
      }
      const loaded = res.value;
      setActiveDoc(loaded);
      setDraft(loaded?.content ?? "");
    });
    return () => {
      active = false;
    };
  }, [environmentId, bot.id, listDocs, readDoc]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refreshes bot memory documents when the agent updates them in the background.
  useEffect(() => {
    if (documentVersion === 0) return;
    let active = true;
    void listDocs({ environmentId, input: { botId: bot.id } }).then((res) => {
      if (active && res._tag === "Success") {
        setDocs(res.value.filter((doc) => doc.kind !== "playbook"));
      }
    });
    const pathToReload = selectedPathRef.current;
    const requestId = loadRequestIdRef.current + 1;
    loadRequestIdRef.current = requestId;
    void readDoc({ environmentId, input: { botId: bot.id, path: pathToReload } }).then((res) => {
      if (!active || loadRequestIdRef.current !== requestId || res._tag === "Failure") return;
      if (dirtyRef.current) {
        setExternallyUpdated(true);
        return;
      }
      setActiveDoc(res.value);
      setDraft(res.value?.content ?? "");
      setExternallyUpdated(false);
    });
    return () => {
      active = false;
    };
  }, [documentVersion, environmentId, bot.id, listDocs, readDoc]);

  const handleSave = async () => {
    if (
      loadingDoc ||
      loadError !== null ||
      (activeDoc !== null && activeDoc.path !== selectedPath)
    ) {
      return;
    }
    const targetPath = selectedPath;
    setSaving(true);
    const res = await writeDoc({
      environmentId,
      input: {
        botId: bot.id,
        path: targetPath,
        content: draft,
        ...(activeDoc ? { expectedRevision: activeDoc.revision } : {}),
      },
    });
    setSaving(false);
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save document`,
        description: failureMessage(res),
      });
      return;
    }
    const saved = res.value;
    if (selectedPathRef.current === saved.path) {
      setActiveDoc(saved);
      setDraft(saved.content);
      setExternallyUpdated(false);
    }
    await reloadList();
    toastManager.add({ type: "success", title: gt`Saved ${{ path: saved.path }}` });
  };

  const handleRevert = async () => {
    if (loadingDoc || loadError !== null) return;
    const res = await revertDoc({
      environmentId,
      input: { botId: bot.id, path: selectedPath },
    });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not revert document`,
        description: failureMessage(res),
      });
      return;
    }
    const restored = res.value;
    if (selectedPathRef.current === restored.path) {
      setActiveDoc(restored);
      setDraft(restored.content);
      setExternallyUpdated(false);
    }
    await reloadList();
    toastManager.add({ type: "success", title: gt`Reverted ${{ path: restored.path }}` });
  };

  const handleCreateTopic = async () => {
    const slug = slugifyFile(newTopicName);
    if (!slug) return;
    const path = `memory/${slug}.md` as BotDocumentPath;
    const res = await writeDoc({
      environmentId,
      input: {
        botId: bot.id,
        path,
        content: `# ${newTopicName.trim()}\n\n`,
      },
    });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not create topic file`,
        description: failureMessage(res),
      });
      return;
    }
    const saved = res.value;
    setNewTopicName("");
    setAddingTopic(false);
    await reloadList();
    loadRequestIdRef.current += 1;
    setLoadingDoc(false);
    setLoadError(null);
    setSelectedPath(saved.path);
    setActiveDoc(saved);
    setDraft(saved.content);
  };

  const handleDeleteCurrent = async () => {
    if (selectedPath === "SOUL.md" || selectedPath === "MEMORY.md") return;
    const confirmed = await requestConfirmDialog(gt`Delete ${{ path: selectedPath }}?`, {
      variant: "destructive",
    });
    if (!confirmed) return;
    const res = await deleteDoc({ environmentId, input: { botId: bot.id, path: selectedPath } });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not delete document`,
        description: failureMessage(res),
      });
      return;
    }
    await reloadList();
    await loadDocument("MEMORY.md" as BotDocumentPath);
  };

  const handleSearch = async () => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchHits(null);
      return;
    }
    const res = await searchMem({
      environmentId,
      input: { botId: bot.id, query: trimmed, limit: 8 },
    });
    setSearchHits(res._tag === "Success" ? res.value : []);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-2xs text-muted-foreground">
        <span>
          {bot.memoryProvider.kind === "hindsight"
            ? gt`Backend: Hindsight (${{ bank: bot.memoryProvider.bankId }})`
            : gt`Backend: Built-in SQLite + FTS5`}
        </span>
        <Button size="xs" variant="ghost" onClick={() => setAddingTopic((prev) => !prev)}>
          <PlusIcon className="size-3" />
          <T>Topic</T>
        </Button>
      </div>

      {addingTopic ? (
        <div className="flex items-center gap-1.5">
          <Input
            size="sm"
            value={newTopicName}
            placeholder={gt`e.g. conventions`}
            onChange={(event) => setNewTopicName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void handleCreateTopic();
            }}
          />
          <Button size="sm" onClick={() => void handleCreateTopic()}>
            <T>Add</T>
          </Button>
        </div>
      ) : null}

      <div className="flex items-center gap-1.5">
        <InputGroup className="flex-1">
          <InputGroupAddon align="inline-start">
            <SearchIcon className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            size="sm"
            value={searchQuery}
            placeholder={gt`Search memory…`}
            onChange={(event) => {
              setSearchQuery(event.currentTarget.value);
              if (event.currentTarget.value.trim().length === 0) setSearchHits(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") void handleSearch();
            }}
          />
        </InputGroup>
        <Button size="sm" variant="outline" onClick={() => void handleSearch()}>
          <T>Find</T>
        </Button>
      </div>

      {searchHits !== null ? (
        <div className="space-y-1 rounded-lg border border-border p-2">
          <div className="flex items-center justify-between text-2xs text-muted-foreground">
            <span>{gt`${{ count: searchHits.length }} results`}</span>
            <button
              type="button"
              className="cursor-pointer underline"
              onClick={() => {
                setSearchHits(null);
                setSearchQuery("");
              }}
            >
              <T>Clear</T>
            </button>
          </div>
          {searchHits.length === 0 ? (
            <div className="py-1 text-xs text-muted-foreground">
              <T>No matching memory notes.</T>
            </div>
          ) : (
            searchHits.map((hit, idx) => (
              <button
                key={`${hit.source}-${hit.path ?? idx}`}
                type="button"
                onClick={() => {
                  if (hit.path) void loadDocument(hit.path);
                }}
                className="block w-full cursor-pointer rounded-md p-1.5 text-left hover:bg-accent/60"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium text-foreground">{hit.title}</span>
                  <span className="shrink-0 text-3xs text-muted-foreground">{hit.source}</span>
                </div>
                <p className="line-clamp-2 text-2xs text-muted-foreground">{hit.snippet}</p>
              </button>
            ))
          )}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-1">
        {docs.map((doc) => (
          <button
            key={doc.path}
            type="button"
            onClick={() => void loadDocument(doc.path)}
            className={cn(
              "cursor-pointer rounded-md border px-2 py-1 text-2xs transition-colors",
              selectedPath === doc.path
                ? "border-foreground/30 bg-accent font-medium text-foreground"
                : "border-border text-muted-foreground hover:bg-accent/40 hover:text-foreground",
            )}
          >
            {doc.path}
          </button>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span className="truncate font-mono">{selectedPath}</span>
          {activeDoc ? (
            <span className="shrink-0 tabular-nums">
              {activeDoc.updatedBy === "agent"
                ? gt`Rev ${{ rev: activeDoc.revision }} · edited by bot`
                : gt`Rev ${{ rev: activeDoc.revision }} · edited by you`}
            </span>
          ) : null}
        </div>
        {loadError !== null ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive-foreground">
            <span className="min-w-0 truncate">{loadError}</span>
            <Button size="xs" variant="outline" onClick={() => void loadDocument(selectedPath)}>
              <T>Retry</T>
            </Button>
          </div>
        ) : null}
        {externallyUpdated ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-accent/40 px-2.5 py-1.5 text-2xs text-foreground">
            <span>
              <T>Updated by bot while editing.</T>
            </span>
            <Button size="xs" variant="ghost" onClick={() => void loadDocument(selectedPath)}>
              <T>Reload</T>
            </Button>
          </div>
        ) : null}
        <Textarea
          rows={14}
          value={draft}
          disabled={loadingDoc || loadError !== null}
          onChange={(event) => setDraft(event.currentTarget.value)}
          aria-label={selectedPath}
        />
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {activeDoc?.hasPreviousContent && activeDoc.path === selectedPath ? (
              <Button
                size="xs"
                variant="outline"
                disabled={loadingDoc || loadError !== null}
                onClick={() => void handleRevert()}
              >
                <RotateCcwIcon className="size-3" />
                <T>Revert</T>
              </Button>
            ) : null}
            {selectedPath !== "SOUL.md" && selectedPath !== "MEMORY.md" ? (
              <Button size="xs" variant="ghost" onClick={() => void handleDeleteCurrent()}>
                <Trash2Icon className="size-3" />
                <T>Delete</T>
              </Button>
            ) : null}
          </div>
          <Button
            size="xs"
            disabled={!dirty || saving || loadingDoc || loadError !== null}
            onClick={() => void handleSave()}
          >
            {saving ? <T>Saving…</T> : <T>Save</T>}
          </Button>
        </div>
      </div>
    </div>
  );
}

function BotPlaybooksTab({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const routines = useBotRoutines(environmentId, bot.id);

  const listDocs = useAtomCommand(botEnvironment.listDocumentsCommand, { label: "List playbooks" });
  const writeDoc = useAtomCommand(botEnvironment.writeDocument, { label: "Save playbook" });
  const runPlaybook = useAtomCommand(botEnvironment.runPlaybook, { label: "Run playbook" });
  const upsertRoutine = useAtomCommand(botEnvironment.upsertRoutine, { label: "Save routine" });
  const toggleRoutine = useAtomCommand(botEnvironment.toggleRoutine, { label: "Toggle routine" });
  const deleteRoutine = useAtomCommand(botEnvironment.deleteRoutine, { label: "Delete routine" });
  const runRoutineNow = useAtomCommand(botEnvironment.runRoutineNow, { label: "Run routine now" });

  const [playbooks, setPlaybooks] = useState<ReadonlyArray<BotDocumentRef>>([]);
  const [creatingPlaybook, setCreatingPlaybook] = useState(false);
  const [newSlug, setNewSlug] = useState("");
  const [newContent, setNewContent] = useState("");

  const [schedulingPath, setSchedulingPath] = useState<BotDocumentPath | null>(null);
  const [routineName, setRoutineName] = useState("");
  const [scheduleKind, setScheduleKind] = useState<"interval" | "fixed_time">("fixed_time");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [gateCommand, setGateCommand] = useState("");

  const reloadPlaybooks = async () => {
    const res = await listDocs({ environmentId, input: { botId: bot.id } });
    if (res._tag === "Success") setPlaybooks(res.value.filter((doc) => doc.kind === "playbook"));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads bot playbooks when switching bots.
  useEffect(() => {
    let active = true;
    void listDocs({ environmentId, input: { botId: bot.id } }).then((res) => {
      if (active && res._tag === "Success") {
        setPlaybooks(res.value.filter((doc) => doc.kind === "playbook"));
      }
    });
    return () => {
      active = false;
    };
  }, [environmentId, bot.id, listDocs]);

  const handleCreatePlaybook = async () => {
    const slug = slugifyFile(newSlug);
    if (!slug || !newContent.trim()) return;
    const res = await writeDoc({
      environmentId,
      input: {
        botId: bot.id,
        path: `playbooks/${slug}.md` as BotDocumentPath,
        content: newContent.trim(),
      },
    });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save playbook`,
        description: failureMessage(res),
      });
      return;
    }
    setNewSlug("");
    setNewContent("");
    setCreatingPlaybook(false);
    await reloadPlaybooks();
  };

  const handleRunPlaybook = async (path: BotDocumentPath) => {
    const res = await runPlaybook({
      environmentId,
      input: { botId: bot.id, playbookPath: path },
    });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not run playbook`,
        description: failureMessage(res),
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: res.value.threadId },
    });
  };

  const handleSaveRoutine = async () => {
    if (!schedulingPath || !routineName.trim()) return;
    const schedule: ScheduledTaskSchedule =
      scheduleKind === "interval"
        ? {
            type: "interval",
            everyMs: Math.max(1, Number.parseInt(intervalMinutes, 10) || 60) * 60_000,
          }
        : {
            type: "fixed_time",
            timeOfDay: timeOfDay.trim() || "09:00",
          };
    const res = await upsertRoutine({
      environmentId,
      input: {
        botId: bot.id,
        playbookPath: schedulingPath,
        name: routineName.trim(),
        schedule,
        ...(gateCommand.trim().length > 0 ? { gate: { command: gateCommand.trim() } } : {}),
        enabled: true,
      },
    });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not schedule routine`,
        description: failureMessage(res),
      });
      return;
    }
    setSchedulingPath(null);
    setRoutineName("");
    setGateCommand("");
    toastManager.add({ type: "success", title: gt`Routine scheduled` });
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-foreground">
            <T>Playbooks</T>
          </span>
          <Button size="xs" variant="ghost" onClick={() => setCreatingPlaybook((prev) => !prev)}>
            <PlusIcon className="size-3" />
            <T>New</T>
          </Button>
        </div>

        {creatingPlaybook ? (
          <div className="space-y-2 rounded-lg border border-border p-2.5">
            <Input
              size="sm"
              value={newSlug}
              placeholder={gt`Slug (e.g. nightly-audit)`}
              onChange={(event) => setNewSlug(event.currentTarget.value)}
            />
            <Textarea
              rows={4}
              value={newContent}
              placeholder={gt`# Playbook steps…`}
              onChange={(event) => setNewContent(event.currentTarget.value)}
            />
            <div className="flex justify-end gap-1.5">
              <Button size="xs" variant="ghost" onClick={() => setCreatingPlaybook(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="xs" onClick={() => void handleCreatePlaybook()}>
                <T>Save</T>
              </Button>
            </div>
          </div>
        ) : null}

        {playbooks.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
            <T>
              No playbooks yet. Add a reusable procedure you can run on demand or on a schedule.
            </T>
          </div>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border">
            {playbooks.map((doc) => (
              <div key={doc.path} className="flex items-center justify-between gap-2 px-2.5 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-foreground">{doc.title}</div>
                  <div className="truncate font-mono text-3xs text-muted-foreground">
                    {doc.path}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setSchedulingPath(doc.path);
                      setRoutineName(doc.title);
                    }}
                  >
                    <T>Schedule</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={bot.archivedAt !== null}
                    onClick={() => void handleRunPlaybook(doc.path)}
                  >
                    <PlayIcon className="size-3" />
                    <T>Run</T>
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {schedulingPath !== null ? (
        <div className="space-y-2 rounded-lg border border-border p-2.5">
          <div className="text-xs font-medium text-foreground">
            {gt`Schedule ${{ path: schedulingPath }}`}
          </div>
          <Input
            size="sm"
            value={routineName}
            placeholder={gt`Routine name`}
            onChange={(event) => setRoutineName(event.currentTarget.value)}
          />
          <div className="grid grid-cols-2 gap-2">
            <Select
              value={scheduleKind}
              onValueChange={(value) => {
                if (value === "interval" || value === "fixed_time") setScheduleKind(value);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Schedule type`}>
                <SelectValue>
                  {() => (scheduleKind === "fixed_time" ? gt`Daily time` : gt`Interval (min)`)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="fixed_time">{gt`Daily time`}</SelectItem>
                <SelectItem value="interval">{gt`Interval (min)`}</SelectItem>
              </SelectPopup>
            </Select>
            {scheduleKind === "fixed_time" ? (
              <Input
                size="sm"
                value={timeOfDay}
                placeholder="09:00"
                onChange={(event) => setTimeOfDay(event.currentTarget.value)}
                aria-label={gt`Time of day`}
              />
            ) : (
              <Input
                size="sm"
                type="number"
                value={intervalMinutes}
                onChange={(event) => setIntervalMinutes(event.currentTarget.value)}
                aria-label={gt`Interval minutes`}
              />
            )}
          </div>
          <Input
            size="sm"
            value={gateCommand}
            placeholder={gt`Optional gate shell command (runs only if exit 0)`}
            onChange={(event) => setGateCommand(event.currentTarget.value)}
          />
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setSchedulingPath(null)}>
              <T>Cancel</T>
            </Button>
            <Button size="xs" onClick={() => void handleSaveRoutine()}>
              <T>Save routine</T>
            </Button>
          </div>
        </div>
      ) : null}

      <div className="space-y-2">
        <span className="text-xs font-medium text-foreground">
          <T>Scheduled routines</T>
        </span>
        {routines.length === 0 ? (
          <div className="text-xs text-muted-foreground">
            <T>No routines attached yet.</T>
          </div>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border">
            {routines.map((routine) => (
              <div key={routine.id} className="space-y-1.5 px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-foreground">
                      {routine.name}
                    </div>
                    <div className="truncate text-3xs text-muted-foreground">
                      {routine.schedule.type === "interval"
                        ? gt`Every ${{ minutes: Math.round(routine.schedule.everyMs / 60_000) }} min`
                        : routine.schedule.type === "fixed_time"
                          ? gt`Daily at ${{ time: routine.schedule.timeOfDay }}`
                          : routine.schedule.type}
                      {routine.gate ? gt` · gate: ${{ command: routine.gate.command }}` : ""}
                    </div>
                  </div>
                  <Switch
                    checked={routine.enabled}
                    aria-label={routine.name}
                    onCheckedChange={(checked) => {
                      void toggleRoutine({
                        environmentId,
                        input: { routineId: routine.id, enabled: Boolean(checked) },
                      });
                    }}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 text-3xs text-muted-foreground">
                  <span className="truncate">
                    {routine.lastGateError
                      ? routine.lastGateError
                      : routine.nextRunAt
                        ? gt`Next: ${{ time: new Date(routine.nextRunAt).toLocaleString() }}`
                        : gt`Paused`}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={bot.archivedAt !== null}
                      onClick={() => {
                        void runRoutineNow({
                          environmentId,
                          input: { routineId: routine.id },
                        }).then((res) => {
                          if (res._tag === "Failure") {
                            const err = squashAtomCommandFailure(res);
                            toastManager.add({
                              type: "error",
                              title: gt`Routine failed`,
                              description: err instanceof Error ? err.message : String(err),
                            });
                            return;
                          }
                          void navigate({
                            to: "/$environmentId/$threadId",
                            params: { environmentId, threadId: res.value.threadId },
                          });
                        });
                      }}
                    >
                      <PlayIcon className="size-3" />
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        void (async () => {
                          const confirmed = await requestConfirmDialog(
                            gt`Delete routine "${{ name: routine.name }}"?`,
                            { variant: "destructive" },
                          );
                          if (!confirmed) return;
                          const res = await deleteRoutine({
                            environmentId,
                            input: { routineId: routine.id },
                          });
                          if (res._tag === "Failure") {
                            toastManager.add({
                              type: "error",
                              title: gt`Could not delete routine`,
                              description: failureMessage(res),
                            });
                          }
                        })();
                      }}
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function BotSettingsTab({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const environmentLabel =
    environments.find((env) => env.environmentId === environmentId)?.label ?? environmentId;
  const homeProjectTitle =
    projects.find(
      (project) => project.environmentId === environmentId && project.id === bot.homeProjectId,
    )?.title ?? bot.homeProjectId;
  const updateBot = useAtomCommand(botEnvironment.update, { label: "Update bot" });
  const setArchived = useAtomCommand(botEnvironment.setArchived, { label: "Archive bot" });
  const deleteBot = useAtomCommand(botEnvironment.delete, { label: "Delete bot" });

  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description);
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>(bot.runtimeMode);
  const [maxRunsPerDay, setMaxRunsPerDay] = useState(String(bot.maxRunsPerDay));
  const [memoryKind, setMemoryKind] = useState<"builtin" | "hindsight">(bot.memoryProvider.kind);
  const [hindsightUrl, setHindsightUrl] = useState(
    bot.memoryProvider.kind === "hindsight" ? bot.memoryProvider.baseUrl : "http://127.0.0.1:8888",
  );
  const [hindsightBankId, setHindsightBankId] = useState(
    bot.memoryProvider.kind === "hindsight" ? bot.memoryProvider.bankId : bot.handle,
  );
  const [hindsightApiKey, setHindsightApiKey] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    const memoryProvider: BotMemoryProviderConfig =
      memoryKind === "hindsight"
        ? {
            kind: "hindsight",
            baseUrl: hindsightUrl.trim(),
            bankId: hindsightBankId.trim() || bot.handle,
          }
        : { kind: "builtin" };
    const res = await updateBot({
      environmentId,
      input: {
        botId: bot.id,
        name: name.trim() || bot.name,
        description: description.trim(),
        runtimeMode,
        maxRunsPerDay: Math.max(1, Math.min(500, Number.parseInt(maxRunsPerDay, 10) || 30)),
        memoryProvider,
        ...(hindsightApiKey.trim().length > 0 ? { hindsightApiKey: hindsightApiKey.trim() } : {}),
      },
    });
    setSaving(false);
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save bot settings`,
        description: failureMessage(res),
      });
      return;
    }
    setHindsightApiKey("");
    toastManager.add({ type: "success", title: gt`Bot settings saved` });
  };

  const handleToggleArchive = async () => {
    const nextArchived = bot.archivedAt === null;
    const res = await setArchived({
      environmentId,
      input: { botId: bot.id, archived: nextArchived },
    });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: nextArchived ? gt`Could not archive bot` : gt`Could not restore bot`,
        description: failureMessage(res),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: nextArchived ? gt`Bot archived` : gt`Bot restored`,
    });
  };

  const handleDelete = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Delete bot "${{ name: bot.name }}" and all of its memory documents and routines? Existing threads stay untouched.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const res = await deleteBot({ environmentId, input: { botId: bot.id } });
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not delete bot`,
        description: failureMessage(res),
      });
      return;
    }
    void navigate({ to: "/board" });
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="truncate">
          @{bot.handle}
          {environments.length > 1 ? ` · ${environmentLabel}` : ""}
        </span>
        <span className="shrink-0 tabular-nums">
          {gt`${{ used: bot.runsToday }} / ${{ cap: bot.maxRunsPerDay }} runs today`}
        </span>
      </div>

      <div className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
          <span>
            <T>Home project</T>
          </span>
          <span className="truncate font-medium text-foreground">{homeProjectTitle}</span>
        </div>
      </div>

      <div className="space-y-1">
        <label htmlFor="bot-set-name" className="text-xs font-medium text-foreground">
          <T>Name</T>
        </label>
        <Input
          id="bot-set-name"
          size="sm"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </div>

      <div className="space-y-1">
        <label htmlFor="bot-set-desc" className="text-xs font-medium text-foreground">
          <T>Description</T>
        </label>
        <Textarea
          id="bot-set-desc"
          rows={2}
          value={description}
          onChange={(event) => setDescription(event.currentTarget.value)}
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            <T>Runtime mode</T>
          </span>
          <Select
            value={runtimeMode}
            onValueChange={(value) => {
              if (
                value === "approval-required" ||
                value === "auto-accept-edits" ||
                value === "auto" ||
                value === "full-access"
              ) {
                setRuntimeMode(value);
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Runtime mode`}>
              <SelectValue>
                {() =>
                  runtimeMode === "full-access"
                    ? gt`Full access`
                    : runtimeMode === "auto"
                      ? gt`Auto`
                      : runtimeMode === "auto-accept-edits"
                        ? gt`Auto-accept edits`
                        : gt`Supervised`
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="full-access">{gt`Full access`}</SelectItem>
              <SelectItem value="auto">{gt`Auto`}</SelectItem>
              <SelectItem value="auto-accept-edits">{gt`Auto-accept edits`}</SelectItem>
              <SelectItem value="approval-required">{gt`Supervised`}</SelectItem>
            </SelectPopup>
          </Select>
        </div>

        <div className="space-y-1">
          <label htmlFor="bot-set-cap" className="text-xs font-medium text-foreground">
            <T>Daily run cap</T>
          </label>
          <Input
            id="bot-set-cap"
            size="sm"
            type="number"
            value={maxRunsPerDay}
            onChange={(event) => setMaxRunsPerDay(event.currentTarget.value)}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <span className="text-xs font-medium text-foreground">
          <T>Memory backend</T>
        </span>
        <Select
          value={memoryKind}
          onValueChange={(value) => {
            if (value === "builtin" || value === "hindsight") setMemoryKind(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Memory backend`}>
            <SelectValue>
              {() =>
                memoryKind === "hindsight"
                  ? gt`Hindsight (HTTP + fallback)`
                  : gt`Built-in (SQLite + FTS5)`
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="builtin">{gt`Built-in (SQLite + FTS5)`}</SelectItem>
            <SelectItem value="hindsight">{gt`Hindsight (HTTP + fallback)`}</SelectItem>
          </SelectPopup>
        </Select>
        {memoryKind === "hindsight" ? (
          <div className="space-y-1.5 pt-1">
            <Input
              size="sm"
              value={hindsightUrl}
              placeholder="http://127.0.0.1:8888"
              onChange={(event) => setHindsightUrl(event.currentTarget.value)}
            />
            <Input
              size="sm"
              value={hindsightBankId}
              placeholder={bot.handle}
              onChange={(event) => setHindsightBankId(event.currentTarget.value)}
            />
            <Input
              size="sm"
              type="password"
              value={hindsightApiKey}
              placeholder={
                bot.hasHindsightApiKey
                  ? gt`API key stored (enter to replace)`
                  : gt`Optional API key`
              }
              onChange={(event) => setHindsightApiKey(event.currentTarget.value)}
            />
          </div>
        ) : null}
      </div>

      <div className="flex justify-end pt-1">
        <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
          {saving ? <T>Saving…</T> : <T>Save settings</T>}
        </Button>
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <Button
          size="sm"
          variant="outline"
          className="w-full justify-start"
          onClick={() => void handleToggleArchive()}
        >
          {bot.archivedAt === null ? (
            <>
              <ArchiveIcon className="size-3.5" />
              <T>Archive bot (pauses routines)</T>
            </>
          ) : (
            <>
              <ArchiveRestoreIcon className="size-3.5" />
              <T>Restore bot</T>
            </>
          )}
        </Button>

        <Button
          size="sm"
          variant="destructive-outline"
          className="w-full justify-start"
          onClick={() => void handleDelete()}
        >
          <Trash2Icon className="size-3.5" />
          <T>Delete bot</T>
        </Button>
      </div>
    </div>
  );
}

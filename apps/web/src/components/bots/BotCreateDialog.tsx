import {
  BOT_DEFAULT_MAX_RUNS_PER_DAY,
  BOT_HANDLE_PATTERN,
  type BotMemoryProviderConfig,
  type BotTemplate,
  type EnvironmentId,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import {
  botEnvironment,
  useBotCreateDialogStore,
  useBotSupportedEnvironmentIds,
} from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { BotMonogram } from "./BotMonogram";

function slugifyHandle(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 32);
}

export function BotCreateDialog() {
  const gt = useGT();
  const navigate = useNavigate();
  const location = useLocation();
  const open = useBotCreateDialogStore((state) => state.open);
  const setOpen = useBotCreateDialogStore((state) => state.setOpen);
  const supportedEnvIds = useBotSupportedEnvironmentIds();
  const { environments } = useEnvironments();
  const allProjects = useProjects();

  const createBot = useAtomCommand(botEnvironment.create, { label: "Create bot" });
  const ensureMainThread = useAtomCommand(botEnvironment.ensureMainThread, {
    label: "Ensure bot main thread",
  });
  const loadTemplates = useAtomCommand(botEnvironment.listTemplatesCommand, {
    label: "Load bot templates",
  });

  const [templates, setTemplates] = useState<ReadonlyArray<BotTemplate>>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("scratch");
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | "">("");
  const [homeProjectId, setHomeProjectId] = useState<ProjectId | "">("");
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [handleTouched, setHandleTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [soul, setSoul] = useState("");
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>("auto-accept-edits");
  const [memoryKind, setMemoryKind] = useState<"builtin" | "hindsight">("builtin");
  const [hindsightUrl, setHindsightUrl] = useState("http://127.0.0.1:8888");
  const [hindsightBankId, setHindsightBankId] = useState("");
  const [hindsightApiKey, setHindsightApiKey] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const routeEnvironmentId = (() => {
    const segments = location.pathname.split("/").filter(Boolean);
    const candidate = segments[0] === "bots" ? segments[1] : segments[0];
    if (!candidate) return null;
    try {
      const decoded = decodeURIComponent(candidate) as EnvironmentId;
      return supportedEnvIds.includes(decoded) ? decoded : null;
    } catch {
      return null;
    }
  })();
  const effectiveEnvId =
    (environmentId && supportedEnvIds.includes(environmentId)
      ? environmentId
      : (routeEnvironmentId ?? supportedEnvIds[0])) ?? null;
  const envProjects = effectiveEnvId
    ? allProjects.filter(
        (project) => project.environmentId === effectiveEnvId && !project.archivedAt,
      )
    : [];
  const effectiveProjectId =
    (homeProjectId && envProjects.some((p) => p.id === homeProjectId)
      ? homeProjectId
      : envProjects[0]?.id) ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches server bot templates once when the dialog opens or target machine changes.
  useEffect(() => {
    if (!open || effectiveEnvId === null) return;
    let active = true;
    void loadTemplates({ environmentId: effectiveEnvId, input: {} }).then((result) => {
      if (active && result._tag === "Success") setTemplates(result.value);
    });
    return () => {
      active = false;
    };
  }, [open, effectiveEnvId, loadTemplates]);

  const applyTemplate = (templateId: string) => {
    setSelectedTemplateId(templateId);
    if (templateId === "scratch") {
      setName("");
      setHandle("");
      setHandleTouched(false);
      setDescription("");
      setSoul("");
      return;
    }
    const found = templates.find((item) => item.id === templateId);
    if (!found) return;
    setName(found.name);
    setHandle(found.handle);
    setHandleTouched(false);
    setDescription(found.description);
    setSoul(found.soul);
  };

  const normalizedHandle = handle.trim().toLowerCase();
  const handleValid = BOT_HANDLE_PATTERN.test(normalizedHandle);
  const hindsightValid =
    memoryKind === "builtin" ||
    (hindsightUrl.trim().length > 0 && (hindsightBankId.trim() || normalizedHandle).length > 0);
  const canSubmit =
    !submitting &&
    effectiveEnvId !== null &&
    effectiveProjectId !== null &&
    name.trim().length > 0 &&
    handleValid &&
    hindsightValid;

  const handleSubmit = async () => {
    if (!canSubmit || effectiveEnvId === null || effectiveProjectId === null) return;
    setSubmitting(true);
    const memoryProvider: BotMemoryProviderConfig =
      memoryKind === "hindsight"
        ? {
            kind: "hindsight",
            baseUrl: hindsightUrl.trim(),
            bankId: hindsightBankId.trim() || normalizedHandle,
          }
        : { kind: "builtin" };

    const createdRes = await createBot({
      environmentId: effectiveEnvId,
      input: {
        handle: normalizedHandle,
        name: name.trim(),
        description: description.trim(),
        homeProjectId: effectiveProjectId,
        runtimeMode,
        memoryProvider,
        ...(memoryKind === "hindsight" && hindsightApiKey.trim().length > 0
          ? { hindsightApiKey: hindsightApiKey.trim() }
          : {}),
        maxRunsPerDay: BOT_DEFAULT_MAX_RUNS_PER_DAY,
        ...(soul.trim().length > 0 ? { soul: soul.trim() } : {}),
        ...(selectedTemplateId !== "scratch" ? { templateId: selectedTemplateId } : {}),
      },
    });
    if (createdRes._tag === "Failure") {
      const error = squashAtomCommandFailure(createdRes);
      toastManager.add({
        type: "error",
        title: gt`Could not create bot`,
        description: error instanceof Error ? error.message : String(error),
      });
      setSubmitting(false);
      return;
    }
    const created = createdRes.value;
    await ensureMainThread({
      environmentId: effectiveEnvId,
      input: { botId: created.id },
    });
    setOpen(false);
    applyTemplate("scratch");
    setHindsightApiKey("");
    setSubmitting(false);
    void navigate({
      to: "/bots/$environmentId/$botId",
      params: { environmentId: effectiveEnvId, botId: created.id },
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>New bot</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Create a persistent bot with layered memory, playbooks, and optional scheduled
              routines.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {/* Single-column discovery list */}
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Template</T>
              </div>
              <div className="divide-y divide-border rounded-lg border border-border">
                <button
                  type="button"
                  onClick={() => applyTemplate("scratch")}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-accent/50",
                    selectedTemplateId === "scratch" && "bg-accent/70",
                  )}
                >
                  <BotMonogram name="NB" handle="new" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">
                      <T>Start from scratch</T>
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      <T>Empty identity and memory index ready for your own instructions.</T>
                    </div>
                  </div>
                </button>
                {templates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    onClick={() => applyTemplate(template.id)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-accent/50",
                      selectedTemplateId === template.id && "bg-accent/70",
                    )}
                  >
                    <BotMonogram name={template.name} handle={template.handle} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {template.name}
                        </span>
                        <span className="text-2xs text-muted-foreground">@{template.handle}</span>
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {template.description}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="bot-create-name" className="text-xs font-medium text-foreground">
                  <T>Name</T>
                </label>
                <Input
                  id="bot-create-name"
                  value={name}
                  placeholder={gt`PR Reviewer`}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setName(next);
                    if (!handleTouched) setHandle(slugifyHandle(next));
                  }}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="bot-create-handle" className="text-xs font-medium text-foreground">
                  <T>Handle</T>
                </label>
                <Input
                  id="bot-create-handle"
                  value={handle}
                  placeholder="pr-reviewer"
                  onChange={(event) => {
                    setHandleTouched(true);
                    setHandle(event.currentTarget.value.toLowerCase());
                  }}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              {supportedEnvIds.length > 1 ? (
                <div className="space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    <T>Machine</T>
                  </span>
                  <Select
                    value={effectiveEnvId ?? ""}
                    onValueChange={(value) => {
                      if (value) setEnvironmentId(value as EnvironmentId);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Machine`}>
                      <SelectValue>
                        {() =>
                          environments.find((item) => item.environmentId === effectiveEnvId)
                            ?.label ?? effectiveEnvId
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {supportedEnvIds.map((envId) => {
                        const label =
                          environments.find((item) => item.environmentId === envId)?.label ?? envId;
                        return (
                          <SelectItem key={envId} value={envId}>
                            {label}
                          </SelectItem>
                        );
                      })}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              <div className={cn("space-y-1", supportedEnvIds.length <= 1 && "col-span-2")}>
                <span className="text-xs font-medium text-foreground">
                  <T>Home project</T>
                </span>
                {envProjects.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border px-2.5 py-2 text-xs text-muted-foreground">
                    <T>Add an active project on this machine before creating a bot.</T>
                  </p>
                ) : (
                  <Select
                    value={effectiveProjectId ?? ""}
                    onValueChange={(value) => {
                      if (value) setHomeProjectId(value as ProjectId);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Home project`}>
                      <SelectValue placeholder={gt`Select a project`}>
                        {() =>
                          envProjects.find((project) => project.id === effectiveProjectId)?.title ??
                          gt`Select a project`
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {envProjects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
              </div>
            </div>

            <div className="space-y-1">
              <span className="text-xs font-medium text-foreground">
                <T>Runtime mode</T>
              </span>
              <Select
                value={runtimeMode}
                onValueChange={(value) => {
                  if (value) setRuntimeMode(value as RuntimeMode);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Runtime mode`}>
                  <SelectValue>
                    {() =>
                      runtimeMode === "full-access"
                        ? gt`Full access`
                        : runtimeMode === "auto-accept-edits"
                          ? gt`Auto-accept edits`
                          : gt`Supervised (ask first)`
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="full-access">{gt`Full access`}</SelectItem>
                  <SelectItem value="auto-accept-edits">{gt`Auto-accept edits`}</SelectItem>
                  <SelectItem value="approval-required">{gt`Supervised (ask first)`}</SelectItem>
                </SelectPopup>
              </Select>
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
                        ? gt`Hindsight (HTTP + local fallback)`
                        : gt`Built-in (SQLite + FTS5)`
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="builtin">{gt`Built-in (SQLite + FTS5)`}</SelectItem>
                  <SelectItem value="hindsight">{gt`Hindsight (HTTP + local fallback)`}</SelectItem>
                </SelectPopup>
              </Select>
              {memoryKind === "hindsight" ? (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <Input
                    value={hindsightUrl}
                    placeholder="http://127.0.0.1:8888"
                    onChange={(event) => setHindsightUrl(event.currentTarget.value)}
                    aria-label={gt`Hindsight URL`}
                  />
                  <Input
                    value={hindsightBankId}
                    placeholder={normalizedHandle || "bank-id"}
                    onChange={(event) => setHindsightBankId(event.currentTarget.value)}
                    aria-label={gt`Hindsight bank ID`}
                  />
                  <div className="col-span-2">
                    <Input
                      type="password"
                      value={hindsightApiKey}
                      placeholder={gt`Optional API key (stored in server secrets)`}
                      onChange={(event) => setHindsightApiKey(event.currentTarget.value)}
                      aria-label={gt`Hindsight API key`}
                    />
                  </div>
                </div>
              ) : null}
            </div>

            <div className="space-y-1">
              <label htmlFor="bot-create-soul" className="text-xs font-medium text-foreground">
                <T>Identity (SOUL.md)</T>
              </label>
              <Textarea
                id="bot-create-soul"
                rows={5}
                value={soul}
                placeholder={gt`Define this bot's identity, goals, and guardrails…`}
                onChange={(event) => setSoul(event.currentTarget.value)}
              />
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {submitting ? <T>Creating…</T> : <T>Create bot</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

import type { BoardEntry, BoardThreadEntry } from "@t3tools/client-runtime/state/board-lanes";
import type { BotRecord, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { FilterIcon, InboxIcon, PlusIcon, SearchIcon, WorkflowIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { cn, normalizeSearchText } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useCommandBoardData, useOpenBoardEntry } from "../../state/board";
import {
  useBotCreateDialogStore,
  useBotSnapshots,
  useBotSupportedEnvironmentIds,
} from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { BotMonogram } from "../bots/BotMonogram";
import { ProjectFavicon } from "../ProjectFavicon";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd } from "../ui/kbd";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { CommandBoardPeek } from "./CommandBoardPeek";

type EntryTypeFilter = "all" | "threads" | "bots" | "workflows";

function formatCompactAge(timestampMs: number, nowMs: number): string {
  if (!timestampMs) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function statusDotClass(entry: BoardEntry): string {
  if (entry.kind === "workflow") {
    return entry.workflowState === "paused" ? "bg-destructive" : "bg-warning";
  }
  if (entry.isError) return "bg-destructive";
  if (entry.lane === "needs_you") return "bg-warning";
  if (entry.lane === "working") return "bg-info";
  return "bg-success";
}

function BoardRow({
  entry,
  selected,
  nowMs,
  showEnvironment,
  environmentLabel,
  project,
  botOwner,
  onSelect,
  onOpen,
}: {
  readonly entry: BoardEntry;
  readonly selected: boolean;
  readonly nowMs: number;
  readonly showEnvironment: boolean;
  readonly environmentLabel: string | null;
  readonly project: ReturnType<typeof useProjects>[number] | null;
  readonly botOwner: BotRecord | null;
  readonly onSelect: () => void;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const age = formatCompactAge(
    entry.lane === "needs_you" ? entry.waitingSinceMs : entry.updatedAtMs,
    nowMs,
  );
  const reasonLabel =
    entry.kind === "workflow"
      ? entry.workflowState === "question"
        ? gt`Question`
        : entry.workflowState === "paused"
          ? gt`Paused`
          : gt`Running`
      : entry.needsYouReason === "approval"
        ? gt`Approve`
        : entry.needsYouReason === "input"
          ? gt`Answer`
          : entry.needsYouReason === "request"
            ? gt`Request`
            : entry.needsYouReason === "fleet_blocked"
              ? gt`Worker waiting`
              : entry.needsYouReason === "limited"
                ? gt`Usage limit`
                : entry.isError
                  ? gt`Failed`
                  : entry.lane === "working"
                    ? entry.queuedTurnCount > 0
                      ? gt`${{ count: entry.queuedTurnCount }} queued`
                      : gt`Working`
                    : entry.openPullRequestCount > 0
                      ? gt`PR open`
                      : gt`Ready`;

  return (
    <button
      type="button"
      onClick={onSelect}
      onDoubleClick={onOpen}
      className={cn(
        "group flex w-full items-start gap-2.5 px-3 py-2.5 text-left outline-hidden transition-colors hover:bg-sidebar-row-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/70 select-none",
        selected && "bg-sidebar-row-hover",
      )}
    >
      <span
        aria-hidden="true"
        className={cn("mt-1.5 size-2 shrink-0 rounded-full", statusDotClass(entry))}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-sm text-foreground">{entry.title}</span>
          <span
            className={cn(
              "shrink-0 text-xs tabular-nums",
              entry.kind === "thread" && entry.isError
                ? "text-destructive"
                : entry.lane === "needs_you"
                  ? "text-foreground"
                  : "text-muted-foreground",
            )}
          >
            {reasonLabel}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
          {entry.kind === "workflow" ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <WorkflowIcon className="size-3 shrink-0" />
              <span className="truncate">{entry.workflow}</span>
            </span>
          ) : botOwner ? (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <BotMonogram name={botOwner.name} handle={botOwner.handle} />
              <span className="truncate">@{botOwner.handle}</span>
            </span>
          ) : project ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <ProjectFavicon project={project} className="size-3 shrink-0" />
              <span className="truncate">{project.title}</span>
            </span>
          ) : null}
          {showEnvironment && environmentLabel ? (
            <span className="truncate text-muted-foreground/75">{environmentLabel}</span>
          ) : null}
          {entry.kind === "thread" && entry.fleet && entry.fleet.blocked > 1 ? (
            <span className="shrink-0 tabular-nums text-foreground">{entry.fleet.blocked}</span>
          ) : null}
          {age ? <span className="ms-auto shrink-0 tabular-nums">{age}</span> : null}
        </div>
      </div>
    </button>
  );
}

function LaneHeader({
  title,
  count,
  emphasize,
}: {
  readonly title: string;
  readonly count: number;
  readonly emphasize?: boolean;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-3 select-none">
      <span className="text-xs font-medium text-muted-foreground">{title}</span>
      <span
        className={cn(
          "text-xs tabular-nums",
          emphasize && count > 0 ? "font-medium text-foreground" : "text-muted-foreground",
        )}
      >
        {count}
      </span>
    </div>
  );
}

export function CommandBoardPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const mainArea = workspaceAreaProps("main", 1, gt`Command board`);
  const { lanes } = useCommandBoardData();
  const openEntry = useOpenBoardEntry();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const botSnapshots = useBotSnapshots();
  const botSupportedEnvs = useBotSupportedEnvironmentIds();
  const openBotCreateDialog = useBotCreateDialogStore((state) => state.openDialog);

  const botOwnerOf = (entry: BoardEntry): BotRecord | null => {
    if (entry.kind !== "thread") return null;
    const snap = botSnapshots.get(entry.environmentId);
    if (!snap) return null;
    const ownerId = snap.threadOwners[entry.ref.threadId];
    if (!ownerId) return null;
    return snap.bots.find((bot) => bot.id === ownerId) ?? null;
  };

  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<string>("all");
  const [typeFilter, setTypeFilter] = useState<EntryTypeFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [peekOpen, setPeekOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes relative wait ages on a 30s wall-clock timer
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const environmentById = new Map(environments.map((env) => [env.environmentId, env]));
  const projectByKey = new Map(projects.map((proj) => [`${proj.environmentId}:${proj.id}`, proj]));
  const showEnvironment = environments.length > 1;
  const normalizedQuery = normalizeSearchText(query);

  const matchesFilters = (entry: BoardEntry): boolean => {
    if (typeFilter === "threads" && entry.kind !== "thread") return false;
    if (typeFilter === "bots" && botOwnerOf(entry) === null) return false;
    if (typeFilter === "workflows" && entry.kind !== "workflow") return false;
    if (scopeFilter.startsWith("env:")) {
      const envId = scopeFilter.slice(4) as EnvironmentId;
      if (entry.environmentId !== envId) return false;
    } else if (scopeFilter.startsWith("proj:")) {
      const target = scopeFilter.slice(5);
      if (entry.kind !== "thread") return false;
      if (`${entry.environmentId}:${entry.projectId}` !== target) return false;
    }
    if (normalizedQuery) {
      const envLabel = environmentById.get(entry.environmentId)?.label ?? "";
      const projectTitle =
        entry.kind === "thread"
          ? (projectByKey.get(`${entry.environmentId}:${entry.projectId}`)?.title ?? "")
          : entry.workflow;
      const haystack = normalizeSearchText(`${entry.title} ${projectTitle} ${envLabel}`);
      if (!haystack.includes(normalizedQuery)) return false;
    }
    return true;
  };

  const needsYou = lanes.needsYou.filter(matchesFilters);
  const working = lanes.working.filter(matchesFilters);
  const review = lanes.review.filter(matchesFilters) as ReadonlyArray<BoardThreadEntry>;
  const orderedEntries: ReadonlyArray<BoardEntry> = [...needsYou, ...working, ...review];

  const activeEntry =
    selectedKey !== null
      ? (orderedEntries.find((entry) => entry.key === selectedKey) ?? null)
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds J/K/Space/Enter/Escape board navigation on window
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          target.closest('[role="dialog"], [role="menu"], [role="listbox"]') !== null)
      ) {
        return;
      }
      if (
        (event.key === " " || event.key === "Enter") &&
        target instanceof HTMLElement &&
        target.closest('button, a, [role="button"], [role="tab"], [role="menuitem"]') !== null
      ) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (orderedEntries.length === 0) return;

      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        const idx = selectedKey
          ? orderedEntries.findIndex((entry) => entry.key === selectedKey)
          : -1;
        const next = orderedEntries[(idx + 1) % orderedEntries.length];
        if (next) setSelectedKey(next.key);
      } else if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        const idx = selectedKey
          ? orderedEntries.findIndex((entry) => entry.key === selectedKey)
          : 0;
        const prev = orderedEntries[(idx - 1 + orderedEntries.length) % orderedEntries.length];
        if (prev) setSelectedKey(prev.key);
      } else if (event.key === " ") {
        event.preventDefault();
        if (!activeEntry && orderedEntries[0]) {
          setSelectedKey(orderedEntries[0].key);
          setPeekOpen(true);
        } else if (activeEntry) {
          setPeekOpen((open) => !open);
        }
      } else if (event.key === "Enter" && activeEntry) {
        event.preventDefault();
        openEntry(activeEntry);
      } else if (event.key === "Escape" && peekOpen) {
        event.preventDefault();
        setPeekOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const renderEntry = (entry: BoardEntry) => {
    const project =
      entry.kind === "thread"
        ? (projectByKey.get(`${entry.environmentId}:${entry.projectId}`) ?? null)
        : null;
    const environmentLabel = environmentById.get(entry.environmentId)?.label ?? null;
    return (
      <BoardRow
        key={entry.key}
        entry={entry}
        selected={entry.key === activeEntry?.key}
        nowMs={nowMs}
        showEnvironment={showEnvironment}
        environmentLabel={environmentLabel}
        project={project}
        botOwner={botOwnerOf(entry)}
        onSelect={() => {
          setSelectedKey(entry.key);
          setPeekOpen(true);
        }}
        onOpen={() => openEntry(entry)}
      />
    );
  };

  const projectsByEnv = environments.map((env) => ({
    environment: env,
    projects: projects.filter(
      (proj) => proj.environmentId === env.environmentId && !proj.archivedAt,
    ),
  }));

  return (
    <SidebarInset {...mainArea} className="flex h-dvh min-h-0 flex-col">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border select-none">
        <div className="flex min-w-0 items-center gap-2">
          <InboxIcon className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="truncate text-sm font-medium text-foreground">
            <T>Board</T>
          </h1>
          <span
            className={cn(
              "text-xs tabular-nums",
              needsYou.length > 0 ? "font-medium text-foreground" : "text-muted-foreground",
            )}
          >
            {needsYou.length}
          </span>
        </div>

        <div className="ms-auto flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
          <InputGroup className="w-44 sm:w-56">
            <InputGroupAddon align="inline-start">
              <SearchIcon className="size-3.5 text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput
              size="sm"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={gt`Filter…`}
              aria-label={gt`Filter board`}
            />
            {query ? (
              <InputGroupAddon align="inline-end">
                <button
                  type="button"
                  aria-label={gt`Clear filter`}
                  onClick={() => setQuery("")}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>

          <Select
            value={scopeFilter}
            onValueChange={(value) => {
              if (value) setScopeFilter(value);
            }}
          >
            <SelectTrigger size="sm" className="w-40" aria-label={gt`Scope`}>
              <SelectValue>
                {() => {
                  if (scopeFilter === "all") return gt`All projects`;
                  if (scopeFilter.startsWith("env:")) {
                    const envId = scopeFilter.slice(4);
                    const env = environmentById.get(envId as EnvironmentId);
                    return env ? gt`All on ${{ label: env.label }}` : gt`All projects`;
                  }
                  const project = projectByKey.get(scopeFilter);
                  return project ? project.title : gt`All projects`;
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{gt`All projects`}</SelectItem>
              {projectsByEnv.map(({ environment, projects: envProjects }) => (
                <SelectGroup key={environment.environmentId}>
                  <SelectGroupLabel>{environment.label}</SelectGroupLabel>
                  {environments.length > 1 ? (
                    <SelectItem value={`env:${environment.environmentId}`}>
                      {gt`All on ${{ label: environment.label }}`}
                    </SelectItem>
                  ) : null}
                  {envProjects.map((project) => (
                    <SelectItem
                      key={`${environment.environmentId}:${project.id}`}
                      value={`proj:${environment.environmentId}:${project.id}`}
                    >
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectPopup>
          </Select>

          <Menu>
            <MenuTrigger
              render={
                <Button size="sm" variant="ghost">
                  <FilterIcon className="size-3.5" />
                  <span className="hidden sm:inline">
                    {typeFilter === "all"
                      ? gt`All`
                      : typeFilter === "threads"
                        ? gt`Threads`
                        : typeFilter === "bots"
                          ? gt`Bots`
                          : gt`Workflows`}
                  </span>
                </Button>
              }
            />
            <MenuPopup align="end">
              <MenuRadioGroup
                value={typeFilter}
                onValueChange={(value) => setTypeFilter(value as EntryTypeFilter)}
              >
                <MenuRadioItem value="all">{gt`All`}</MenuRadioItem>
                <MenuRadioItem value="threads">{gt`Threads only`}</MenuRadioItem>
                {botSupportedEnvs.length > 0 ? (
                  <MenuRadioItem value="bots">{gt`Bots only`}</MenuRadioItem>
                ) : null}
                <MenuRadioItem value="workflows">{gt`Workflows only`}</MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>

          {botSupportedEnvs.length > 0 ? (
            <Button size="sm" variant="outline" onClick={openBotCreateDialog}>
              <PlusIcon className="size-3.5" />
              <span className="hidden sm:inline">
                <T>New bot</T>
              </span>
            </Button>
          ) : null}
        </div>
      </WorkspacePageHeader>

      {orderedEntries.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-sm text-muted-foreground">
            <T>No active work.</T>
          </p>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void navigate({ to: "/new" })}>
              <span>
                <T>New thread</T>
              </span>
              <Kbd>⌘N</Kbd>
            </Button>
          </div>
        </div>
      ) : peekOpen && activeEntry ? (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 w-96 shrink-0 flex-col overflow-y-auto border-r border-border">
            <section>
              <LaneHeader title={gt`Needs you`} count={needsYou.length} emphasize />
              {needsYou.length === 0 ? (
                <p className="px-3 py-3 text-xs text-muted-foreground">
                  <T>Nothing needs you.</T>
                </p>
              ) : (
                <div className="divide-y divide-border">{needsYou.map(renderEntry)}</div>
              )}
            </section>
            <section className="border-t border-border">
              <LaneHeader title={gt`Working`} count={working.length} />
              <div className="divide-y divide-border">{working.map(renderEntry)}</div>
            </section>
            <section className="border-t border-border">
              <LaneHeader title={gt`Review`} count={review.length} />
              <div className="divide-y divide-border">{review.map(renderEntry)}</div>
            </section>
          </div>
          <CommandBoardPeek
            entry={activeEntry}
            onOpen={() => openEntry(activeEntry)}
            onClose={() => setPeekOpen(false)}
          />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-y-auto xl:grid-cols-3 xl:divide-x xl:divide-y-0">
          <section className="flex min-h-0 min-w-72 flex-col">
            <LaneHeader title={gt`Needs you`} count={needsYou.length} emphasize />
            {needsYou.length === 0 ? (
              <p className="px-3 py-4 text-xs text-muted-foreground">
                <T>Nothing needs you.</T>
              </p>
            ) : (
              <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto">
                {needsYou.map(renderEntry)}
              </div>
            )}
          </section>

          <section className="flex min-h-0 min-w-72 flex-col">
            <LaneHeader title={gt`Working`} count={working.length} />
            {working.length === 0 ? (
              <p className="px-3 py-4 text-xs text-muted-foreground">
                <T>Nothing running.</T>
              </p>
            ) : (
              <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto">
                {working.map(renderEntry)}
              </div>
            )}
          </section>

          <section className="flex min-h-0 min-w-72 flex-col">
            <LaneHeader title={gt`Review`} count={review.length} />
            {review.length === 0 ? (
              <p className="px-3 py-4 text-xs text-muted-foreground">
                <T>Nothing to review.</T>
              </p>
            ) : (
              <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto">
                {review.map(renderEntry)}
              </div>
            )}
          </section>
        </div>
      )}
    </SidebarInset>
  );
}

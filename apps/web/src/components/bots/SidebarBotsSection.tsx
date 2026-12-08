import { classifyThreadForBoard } from "@t3tools/client-runtime/state/board-lanes";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useAllBots, useBotCreateDialogStore, useBotSnapshots } from "../../state/bots";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BotMonogram } from "./BotMonogram";

export function SidebarBotsSection() {
  const gt = useGT();
  const navigate = useNavigate();
  const location = useLocation();
  const allBots = useAllBots();
  const snapshots = useBotSnapshots();
  const threads = useQuietThreadShells(false);
  const { environments } = useEnvironments();
  const openCreateDialog = useBotCreateDialogStore((state) => state.openDialog);
  const [expanded, setExpanded] = useState(true);
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const showEnvironment = environments.length > 1;
  const envLabelById = new Map(environments.map((env) => [env.environmentId, env.label]));
  const compareScopedBots = (
    left: (typeof allBots)[number],
    right: (typeof allBots)[number],
  ): number => {
    const byName = left.bot.name.localeCompare(right.bot.name);
    if (byName !== 0) return byName;
    const leftEnv = envLabelById.get(left.environmentId) ?? left.environmentId;
    const rightEnv = envLabelById.get(right.environmentId) ?? right.environmentId;
    return leftEnv.localeCompare(rightEnv);
  };

  const activeBots = allBots.filter(({ bot }) => bot.archivedAt === null).sort(compareScopedBots);
  const archivedBots = allBots.filter(({ bot }) => bot.archivedAt !== null).sort(compareScopedBots);
  // Zero bots means zero sidebar clutter.
  if (allBots.length === 0) return null;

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

  const totalNeedsYou = Array.from(needsYouByBotKey.values()).reduce(
    (sum, count) => sum + count,
    0,
  );

  return (
    <div className="mb-2 border-b border-sidebar-border/40 pb-2 select-none">
      <div className="flex items-center gap-0.5 pe-1">
        <div className="min-w-0 flex-1 ps-0.5">
          <CollapsibleSectionHeader
            expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            accessory={
              totalNeedsYou > 0 ? (
                <span className="shrink-0 text-2xs text-warning tabular-nums">{totalNeedsYou}</span>
              ) : (
                <span className="shrink-0 text-2xs text-sidebar-muted-foreground tabular-nums">
                  {activeBots.length}
                </span>
              )
            }
          >
            {gt`Bots`}
          </CollapsibleSectionHeader>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`New bot`}
                onClick={openCreateDialog}
              >
                <PlusIcon className="size-3.5" />
              </Button>
            }
          />
          <TooltipPopup side="right">{gt`New bot`}</TooltipPopup>
        </Tooltip>
      </div>

      {expanded ? (
        <ul className="mt-0.5 flex flex-col gap-px" aria-label={gt`Bots`}>
          {activeBots.map(({ environmentId, bot }) => {
            const key = `${environmentId}:${bot.id}`;
            const envLabel = showEnvironment ? (envLabelById.get(environmentId) ?? null) : null;
            const needsYou = needsYouByBotKey.get(key) ?? 0;
            const isRunning = runningByBotKey.get(key) === true;
            const botPath = `/bots/${encodeURIComponent(environmentId)}/${encodeURIComponent(bot.id)}`;
            const isActive =
              location.pathname === botPath ||
              (bot.mainThreadId !== null &&
                location.pathname ===
                  `/${encodeURIComponent(environmentId)}/${encodeURIComponent(bot.mainThreadId)}`);

            return (
              <li key={key}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={() => {
                          void navigate({
                            to: "/bots/$environmentId/$botId",
                            params: { environmentId, botId: bot.id },
                          });
                        }}
                        className={cn(
                          "flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-left text-sm transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                          isActive
                            ? "bg-sidebar-row-selected font-medium text-sidebar-foreground"
                            : "text-sidebar-foreground/85",
                        )}
                      >
                        <BotMonogram name={bot.name} handle={bot.handle} />
                        <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                        {envLabel ? (
                          <span className="max-w-20 shrink-0 truncate text-2xs text-sidebar-muted-foreground">
                            {envLabel}
                          </span>
                        ) : null}
                        {needsYou > 0 ? (
                          <span className="shrink-0 text-2xs font-medium text-warning tabular-nums">
                            {needsYou}
                          </span>
                        ) : isRunning ? (
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-primary"
                            aria-label={gt`Running`}
                          />
                        ) : null}
                      </button>
                    }
                  />
                  <TooltipPopup side="right">
                    <span className="text-xs font-medium">
                      @{bot.handle}
                      {envLabel ? ` · ${envLabel}` : ""}
                    </span>
                    {bot.description ? (
                      <span className="block max-w-56 text-2xs text-muted-foreground">
                        {bot.description}
                      </span>
                    ) : null}
                  </TooltipPopup>
                </Tooltip>
              </li>
            );
          })}
          {archivedBots.length > 0 ? (
            <li className="mt-1">
              <button
                type="button"
                onClick={() => setArchivedExpanded((prev) => !prev)}
                className="flex h-7 w-full cursor-pointer items-center justify-between rounded-lg px-2.5 text-2xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              >
                <span>{gt`Archived (${{ count: archivedBots.length }})`}</span>
                <span>{archivedExpanded ? "−" : "+"}</span>
              </button>
              {archivedExpanded ? (
                <ul className="mt-0.5 flex flex-col gap-px">
                  {archivedBots.map(({ environmentId, bot }) => {
                    const key = `${environmentId}:${bot.id}`;
                    const envLabel = showEnvironment
                      ? (envLabelById.get(environmentId) ?? null)
                      : null;
                    const botPath = `/bots/${encodeURIComponent(environmentId)}/${encodeURIComponent(bot.id)}`;
                    const isActive = location.pathname === botPath;
                    return (
                      <li key={key}>
                        <button
                          type="button"
                          onClick={() => {
                            void navigate({
                              to: "/bots/$environmentId/$botId",
                              params: { environmentId, botId: bot.id },
                            });
                          }}
                          className={cn(
                            "flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-left text-xs opacity-70 transition-colors hover:bg-sidebar-row-hover hover:opacity-100",
                            isActive
                              ? "bg-sidebar-row-selected font-medium text-sidebar-foreground"
                              : "text-sidebar-muted-foreground",
                          )}
                        >
                          <BotMonogram name={bot.name} handle={bot.handle} />
                          <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                          {envLabel ? (
                            <span className="max-w-20 shrink-0 truncate text-2xs text-sidebar-muted-foreground">
                              {envLabel}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

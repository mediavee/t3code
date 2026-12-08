import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PanelRightCloseIcon, PanelRightOpenIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { useAtomCommand } from "../../state/use-atom-command";
import { botEnvironment, useBot } from "../../state/bots";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { ThreadRouteView } from "../ThreadRouteView";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { BotInspectorPanel } from "./BotInspectorPanel";
import { BotMonogram } from "./BotMonogram";

export function BotWorkspacePage({
  environmentId,
  botId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
}) {
  const gt = useGT();
  const bot = useBot(environmentId, botId);
  const shells = useQuietThreadShells(false);
  const { environments } = useEnvironments();
  const environmentLabel =
    environments.length > 1
      ? (environments.find((env) => env.environmentId === environmentId)?.label ?? null)
      : null;
  const ensureMainThread = useAtomCommand(botEnvironment.ensureMainThread, {
    label: "Ensure bot main thread",
  });
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [resolvedThreadId, setResolvedThreadId] = useState<ThreadId | null>(null);
  const [ensureError, setEnsureError] = useState<string | null>(null);

  const candidateThreadId = resolvedThreadId ?? bot?.mainThreadId ?? null;
  const candidateShell =
    candidateThreadId !== null
      ? shells.find(
          (shell) => shell.environmentId === environmentId && shell.id === candidateThreadId,
        )
      : undefined;
  const envHasShells = shells.some((shell) => shell.environmentId === environmentId);
  const mainThreadDeletedOrMissing =
    candidateThreadId === null ||
    (candidateShell !== undefined
      ? candidateShell.deletedAt !== null
      : envHasShells && resolvedThreadId === null);
  const mainThreadId = mainThreadDeletedOrMissing ? null : candidateThreadId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lazily provisions or recovers the bot's main thread when absent or deleted.
  useEffect(() => {
    if (!bot || !mainThreadDeletedOrMissing) return;
    let active = true;
    void ensureMainThread({ environmentId, input: { botId: bot.id } }).then((result) => {
      if (!active) return;
      if (result._tag === "Failure") {
        const err = squashAtomCommandFailure(result);
        setEnsureError(err instanceof Error ? err.message : String(err));
        return;
      }
      setEnsureError(null);
      setResolvedThreadId(result.value.threadId);
    });
    return () => {
      active = false;
    };
  }, [environmentId, bot, mainThreadDeletedOrMissing, ensureMainThread]);

  if (!bot) {
    return (
      <SidebarInset className="flex h-dvh min-h-0 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border select-none">
          <h1 className="text-sm font-medium text-foreground">
            <T>Bot</T>
          </h1>
        </WorkspacePageHeader>
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
          <T>Bot not found or still connecting…</T>
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-col">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border select-none">
        <div className="flex min-w-0 items-center gap-2">
          <BotMonogram name={bot.name} handle={bot.handle} size="md" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-sm font-medium text-foreground">{bot.name}</h1>
              <span className="truncate text-xs text-muted-foreground">@{bot.handle}</span>
              {environmentLabel ? (
                <span className="truncate text-2xs text-muted-foreground/80">
                  · {environmentLabel}
                </span>
              ) : null}
              {bot.archivedAt !== null ? (
                <span className="text-2xs text-warning">
                  <T>Archived</T>
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="ms-auto flex items-center gap-2 [-webkit-app-region:no-drag]">
          <span className="text-2xs text-muted-foreground tabular-nums">
            {gt`${{ used: bot.runsToday }}/${{ cap: bot.maxRunsPerDay }} today`}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setInspectorOpen((prev) => !prev)}
            aria-label={inspectorOpen ? gt`Hide bot inspector` : gt`Show bot inspector`}
          >
            {inspectorOpen ? (
              <PanelRightCloseIcon className="size-4" />
            ) : (
              <PanelRightOpenIcon className="size-4" />
            )}
            <T>Inspector</T>
          </Button>
        </div>
      </WorkspacePageHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {mainThreadId !== null ? (
            <ThreadRouteView
              embedded
              target={{
                kind: "server",
                threadRef: { environmentId, threadId: mainThreadId },
              }}
            />
          ) : ensureError !== null ? (
            <div className="flex h-full items-center justify-center p-6 text-sm text-destructive-foreground">
              {ensureError}
            </div>
          ) : (
            <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
              <T>Opening bot workspace…</T>
            </div>
          )}
        </div>

        {inspectorOpen ? <BotInspectorPanel environmentId={environmentId} bot={bot} /> : null}
      </div>
    </SidebarInset>
  );
}

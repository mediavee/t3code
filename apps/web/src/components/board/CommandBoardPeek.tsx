import { useAtomValue } from "@effect/atom-react";
import type {
  BoardEntry,
  BoardThreadEntry,
  BoardWorkflowEntry,
} from "@t3tools/client-runtime/state/board-lanes";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  readWorkflowQuestion,
  type WorkflowQuestionChoice,
} from "@t3tools/client-runtime/workflows";
import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, OctagonXIcon, WorkflowIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useThreadActions } from "../../hooks/useThreadActions";
import { derivePendingApprovals } from "../../session-logic";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { useProject, useThreadProjection, useThreadVisibleTurnItems } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ApprovalText } from "../chat/ApprovalText";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import { useForceStopThread } from "../chat/useForceStopThread";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { toastManager } from "../ui/toast";
import {
  derivePendingThreadRequests,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";

function formatShortPreview(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= 280) return collapsed;
  return `${collapsed.slice(0, 277)}…`;
}

function ThreadPeekBody({
  entry,
  onOpen,
  onClose,
}: {
  readonly entry: BoardThreadEntry;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useEnvironments();
  const environment = useEnvironment(entry.environmentId);
  const project = useProject({ environmentId: entry.environmentId, projectId: entry.projectId });
  const targetRef =
    entry.needsYouReason === "fleet_blocked" && entry.fleet?.firstBlocked
      ? entry.fleet.firstBlocked
      : entry.ref;
  const thread = useThreadProjection(targetRef);
  const visibleItems = useThreadVisibleTurnItems(targetRef);
  const canOperate = useEnvironmentScope(targetRef.environmentId, AuthOrchestrationOperateScope);
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval);
  const { settleThread } = useThreadActions();
  const forceStop = useForceStopThread(entry.environmentId);

  const [respondingId, setRespondingId] = useState<RuntimeRequestId | null>(null);
  const [settling, setSettling] = useState(false);

  const pendingRequests = thread ? derivePendingThreadRequests(thread.projection) : null;
  const pendingApprovals =
    pendingRequests && pendingRequests.approvals.length > 0
      ? derivePendingApprovals(pendingRequests.approvals)
      : [];
  const primaryApproval = pendingApprovals[0] ?? null;

  const handleApprovalDecision = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    setRespondingId(requestId);
    const result = await respondToApproval({
      environmentId: targetRef.environmentId,
      input: {
        threadId: targetRef.threadId,
        requestId,
        decision,
      },
    });
    setRespondingId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not send approval decision`,
        description: error instanceof Error ? error.message : undefined,
      });
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for explicit Cmd/Ctrl+Enter approval while peek shows a live request
  useEffect(() => {
    if (!primaryApproval || !canOperate || primaryApproval.responseCapability !== "live") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void handleApprovalDecision(primaryApproval.requestId, "accept");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const handleStop = async () => {
    const runningChildren = entry.fleet?.running ?? 0;
    if (runningChildren > 0) {
      const confirmed = await requestConfirmDialog(
        gt`This thread has ${{ count: runningChildren }} running child workers that may be interrupted. Stop anyway?`,
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    await forceStop.forceStopThread(entry.ref.threadId);
  };

  const handleSettle = async () => {
    setSettling(true);
    await settleThread(entry.ref);
    setSettling(false);
    onClose();
  };

  const recentMessages: Array<{
    readonly id: string;
    readonly role: "user" | "assistant" | "error";
    readonly text: string;
  }> = [];
  for (let index = visibleItems.length - 1; index >= 0 && recentMessages.length < 3; index -= 1) {
    const turnItem = visibleItems[index]?.item;
    if (!turnItem) continue;
    if (turnItem.type === "assistant_message" && turnItem.text.trim()) {
      recentMessages.unshift({
        id: turnItem.id,
        role: "assistant",
        text: formatShortPreview(turnItem.text),
      });
    } else if (turnItem.type === "user_message" && turnItem.text.trim()) {
      recentMessages.unshift({
        id: turnItem.id,
        role: "user",
        text: formatShortPreview(turnItem.text),
      });
    } else if (turnItem.type === "error" && turnItem.failure.message.trim()) {
      recentMessages.unshift({
        id: turnItem.id,
        role: "error",
        text: formatShortPreview(turnItem.failure.message),
      });
    }
  }

  const showEnvironment = environments.length > 1;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3 select-none">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium text-foreground">{entry.title}</h2>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            {project ? (
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <ProjectFavicon project={project} className="size-3.5 shrink-0" />
                <span className="truncate">{project.title}</span>
              </span>
            ) : null}
            {showEnvironment && environment ? (
              <span className="truncate text-muted-foreground/80">{environment.label}</span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="outline" onClick={onOpen}>
            <span>
              <T>Open thread</T>
            </span>
            <Kbd>↵</Kbd>
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={gt`Close peek`} onClick={onClose}>
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {primaryApproval ? (
          <section className="space-y-2.5 border-b border-border pb-4">
            <div className="flex items-center justify-between gap-2 select-none">
              <p className="text-xs font-medium text-foreground">
                <T>Pending approval</T>
              </p>
              <span className="text-xs text-muted-foreground">
                <Kbd>⌘↵</Kbd>
              </span>
            </div>
            <div className="text-xs">
              {primaryApproval.pushHooks ? (
                <>
                  <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
                  <PushHooksApprovalDetails pushHooks={primaryApproval.pushHooks} />
                </>
              ) : (
                <ApprovalText text={primaryApproval.detail || primaryApproval.requestKind} />
              )}
              {primaryApproval.reason ? (
                <p className="mt-2 text-muted-foreground">{primaryApproval.reason}</p>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2 pt-1">
              <ComposerPendingApprovalActions
                requestId={primaryApproval.requestId}
                isResponding={respondingId === primaryApproval.requestId}
                canRespond={primaryApproval.responseCapability === "live"}
                disabled={!canOperate}
                options={primaryApproval.options}
                onRespondToApproval={handleApprovalDecision}
              />
            </div>
          </section>
        ) : null}

        {entry.needsYouReason === "input" ? (
          <section className="space-y-2 border-b border-border pb-4">
            <p className="text-xs font-medium text-foreground">
              <T>Waiting for your answer</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>Open the thread to review the question and respond.</T>
            </p>
            <Button size="xs" variant="default" onClick={onOpen}>
              <ArrowUpRightIcon className="size-3.5" />
              <span>
                <T>Answer in thread</T>
              </span>
            </Button>
          </section>
        ) : null}

        <section className="space-y-3">
          <p className="text-xs font-medium text-muted-foreground select-none">
            <T>Latest activity</T>
          </p>
          {recentMessages.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No recent messages loaded yet.</T>
            </p>
          ) : (
            <div className="divide-y divide-border">
              {recentMessages.map((item) => (
                <div key={item.id} className="py-2.5 first:pt-0">
                  <p
                    className={
                      item.role === "error"
                        ? "mb-1 text-2xs font-medium text-destructive select-none"
                        : "mb-1 text-2xs font-medium text-muted-foreground select-none"
                    }
                  >
                    {item.role === "user" ? (
                      <T>You</T>
                    ) : item.role === "error" ? (
                      <T>Error</T>
                    ) : (
                      <T>Agent</T>
                    )}
                  </p>
                  <p className="text-xs leading-relaxed text-foreground/90">{item.text}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-2.5 select-none">
        <div className="flex items-center gap-1.5">
          {entry.lane === "working" && forceStop.canForceStop ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={forceStop.stoppingThreadId === entry.ref.threadId}
              onClick={() => void handleStop()}
            >
              <OctagonXIcon className="size-3.5" />
              <span>
                <T>Stop</T>
              </span>
            </Button>
          ) : null}
          {entry.lane === "review" ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={settling}
              onClick={() => void handleSettle()}
            >
              <CheckIcon className="size-3.5" />
              <span>
                <T>Settle</T>
              </span>
            </Button>
          ) : null}
        </div>
        <Button size="xs" variant="ghost" onClick={onOpen}>
          <span>
            <T>Open full conversation</T>
          </span>
          <ArrowUpRightIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

function WorkflowPeekBody({
  entry,
  onOpen,
  onClose,
}: {
  readonly entry: BoardWorkflowEntry;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const environment = useEnvironment(entry.environmentId);
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(entry.environmentId),
  );
  const answerCommand = useAtomCommand(serverEnvironment.answerWorkflowQuestion);
  const [answering, setAnswering] = useState(false);

  const view = entry.question ? readWorkflowQuestion(entry.question) : null;

  const choose = async (choice: WorkflowQuestionChoice) => {
    if (!entry.question || answering) return;
    if (choice.requireReason) {
      onOpen();
      return;
    }
    setAnswering(true);
    const result = await answerCommand({
      environmentId: entry.environmentId,
      input: {
        runId: entry.question.runId,
        name: entry.question.name,
        choice: choice.value,
      },
    });
    setAnswering(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not answer workflow question`,
        description: error instanceof Error ? error.message : undefined,
      });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3 select-none">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <WorkflowIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <h2 className="truncate text-sm font-medium text-foreground">{entry.title}</h2>
          </div>
          <p className="mt-1 truncate text-xs text-muted-foreground">
            {entry.workflow}
            {environment ? ` · ${environment.label}` : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="outline" onClick={onOpen}>
            <span>
              <T>Open workflow</T>
            </span>
            <Kbd>↵</Kbd>
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={gt`Close peek`} onClick={onClose}>
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {view ? (
          <section className="space-y-3">
            <p className="text-sm font-medium text-foreground">{view.title}</p>
            {view.body ? (
              <p className="text-xs leading-relaxed text-muted-foreground">{view.body}</p>
            ) : null}
            {view.choices.length > 0 ? (
              <div className="flex flex-wrap gap-2 pt-1">
                {view.choices.map((choice, index) => (
                  <Button
                    key={choice.value}
                    size="sm"
                    variant={index === 0 ? "default" : "outline"}
                    disabled={!canAnswer || answering}
                    onClick={() => void choose(choice)}
                  >
                    {choice.value}
                  </Button>
                ))}
              </div>
            ) : null}
          </section>
        ) : (
          <section className="space-y-2">
            <p className="text-xs font-medium text-foreground">
              <Var>
                {entry.workflowState === "paused" ? gt`Workflow paused` : gt`Workflow running`}
              </Var>
            </p>
            {entry.detail ? (
              <p className="text-xs leading-relaxed text-muted-foreground">{entry.detail}</p>
            ) : null}
          </section>
        )}
      </div>
    </div>
  );
}

export function CommandBoardPeek({
  entry,
  onOpen,
  onClose,
}: {
  readonly entry: BoardEntry;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  return (
    <aside className="flex min-h-0 flex-1 flex-col border-l border-border bg-background">
      {entry.kind === "thread" ? (
        <ThreadPeekBody entry={entry} onOpen={onOpen} onClose={onClose} />
      ) : (
        <WorkflowPeekBody entry={entry} onOpen={onOpen} onClose={onClose} />
      )}
    </aside>
  );
}

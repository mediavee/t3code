import {
  createDesktopScreenStreamClient,
  type DesktopScreenStreamClient,
} from "@t3tools/client-runtime/desktop-screen/stream";
import { createPreviewFramePainter } from "@t3tools/client-runtime/preview/server-browser-stream";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type {
  DesktopDisplay,
  DesktopDisplayId,
  DesktopKeyModifier,
  DesktopMouseButton,
  DesktopPermissionStatus,
  DesktopScreenAgentCursorEvent,
  DesktopScreenControlEvent,
  DesktopScreenViewportEvent,
} from "@t3tools/contracts/desktopScreen";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangle,
  Bot,
  Eye,
  Hand,
  Monitor,
  RefreshCw,
  ShieldAlert,
  Undo2,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import { AgentCursorMark } from "~/components/preview/AgentBrowserCursor";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import {
  refreshDesktopScreenStreamAccess,
  useDesktopScreenStreamAccess,
} from "~/state/desktopScreenStream";
import { useServerConfigs } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

const MAX_UNAUTHORIZED_REFUSALS = 3;

function getDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

function mouseButtonFromDom(button: number): DesktopMouseButton {
  if (button === 2) return "right";
  if (button === 1) return "middle";
  return "left";
}

function modifiersFromEvent(event: {
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}): DesktopKeyModifier[] {
  const modifiers: DesktopKeyModifier[] = [];
  if (event.shiftKey) modifiers.push("shift");
  if (event.ctrlKey) modifiers.push("ctrl");
  if (event.altKey) modifiers.push("alt");
  if (event.metaKey) modifiers.push("meta");
  return modifiers;
}

interface PlacedAgentCursor {
  readonly phase: "move" | "click";
  readonly sequence: number;
  readonly left: number;
  readonly top: number;
}

export function DesktopScreenPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
}) {
  const { environmentId, visible } = props;
  const gt = useGT();
  const serverConfigs = useServerConfigs();
  const serverConfig = serverConfigs.get(environmentId) ?? null;
  const environmentLabel = serverConfig?.environment.label ?? null;
  const capabilitySupported = serverConfig?.environment.capabilities.desktopScreen === true;
  const enabled = serverConfig?.settings.desktopScreenEnabled === true;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);

  const [connected, setConnected] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [control, setControl] = useState<DesktopScreenControlEvent | null>(null);
  const [viewport, setViewport] = useState<DesktopScreenViewportEvent | null>(null);
  const [displays, setDisplays] = useState<ReadonlyArray<DesktopDisplay>>([]);
  const [activeDisplayId, setActiveDisplayId] = useState<DesktopDisplayId | null>(null);
  const [permissions, setPermissions] = useState<DesktopPermissionStatus | null>(null);
  const [unavailableMessage, setUnavailableMessage] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [agentCursor, setAgentCursor] = useState<PlacedAgentCursor | null>(null);
  const [enabling, setEnabling] = useState(false);
  const [canvasNode, setCanvasNode] = useState<HTMLCanvasElement | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const attachCanvas = (node: HTMLCanvasElement | null) => {
    canvasRef.current = node;
    setCanvasNode(node);
  };
  const clientRef = useRef<DesktopScreenStreamClient | null>(null);
  const viewportRef = useRef<DesktopScreenViewportEvent | null>(null);
  const controlRef = useRef<DesktopScreenControlEvent | null>(null);
  const unauthorizedRef = useRef(0);
  const cursorSequenceRef = useRef(0);
  const pendingMoveRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const pressedButtonRef = useRef<{
    readonly button: DesktopMouseButton;
    readonly x: number;
    readonly y: number;
    readonly displayId: DesktopDisplayId;
  } | null>(null);

  const shouldStream = visible && capabilitySupported && enabled && !accessDenied;
  const access = useDesktopScreenStreamAccess(environmentId, { retry: shouldStream });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks browser visibility to pause/resume the WebSocket frame stream
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      clientRef.current?.setPaused(!visible || document.hidden);
    };
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [visible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers a non-passive wheel listener on the live canvas node so preventDefault stops host page scrolling even after toggling the feature on
  useEffect(() => {
    if (!canvasNode) return;
    const onWheel = (event: WheelEvent) => {
      if (controlRef.current?.controller !== "you") return;
      const currentViewport = viewportRef.current;
      if (!currentViewport) return;
      const rect = canvasNode.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      event.preventDefault();
      const normX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const normY = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      clientRef.current?.send({
        type: "scroll",
        x: Math.round(normX * currentViewport.logicalWidth),
        y: Math.round(normY * currentViewport.logicalHeight),
        // Unified scroll convention: positive deltaY scrolls down (matches DOM WheelEvent.deltaY).
        deltaX: Math.round(event.deltaX),
        deltaY: Math.round(event.deltaY),
        displayId: currentViewport.displayId,
      });
    };
    canvasNode.addEventListener("wheel", onWheel, { passive: false });
    return () => canvasNode.removeEventListener("wheel", onWheel);
  }, [canvasNode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages the live desktop screen WebSocket stream and canvas painter lifecycle
  useEffect(() => {
    const canvas = canvasNode;
    if (!shouldStream || !access || !canvas) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;

    const painter = createPreviewFramePainter(canvas, () => {
      setHasFrame(true);
      setUnavailableMessage(null);
      setLastError(null);
    });

    const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 1.5) : 1;
    const stageRect = stageRef.current?.getBoundingClientRect();
    const maxWidth = Math.max(960, Math.min(1280, Math.round((stageRect?.width || 1280) * dpr)));
    const maxHeight = Math.max(600, Math.min(800, Math.round((stageRect?.height || 800) * dpr)));

    const client = createDesktopScreenStreamClient(
      {
        access,
        maxWidth,
        maxHeight,
        paused: getDocumentHidden(),
      },
      {
        onFrame: (jpeg) => {
          unauthorizedRef.current = 0;
          painter.paint(jpeg);
        },
        onViewport: (nextViewport) => {
          viewportRef.current = nextViewport;
          setViewport(nextViewport);
        },
        onDisplays: (update) => {
          setDisplays(update.displays);
          setActiveDisplayId(update.activeDisplayId);
        },
        onPermissions: (nextPermissions) => {
          setPermissions(nextPermissions);
        },
        onControl: (nextControl) => {
          controlRef.current = nextControl;
          setControl(nextControl);
        },
        onAgentCursor: (event: DesktopScreenAgentCursorEvent) => {
          const currentCanvas = canvasRef.current;
          const currentStage = stageRef.current;
          const currentViewport = viewportRef.current;
          if (!currentCanvas || !currentStage || !currentViewport) return;
          if (event.displayId !== currentViewport.displayId) return;
          const canvasRect = currentCanvas.getBoundingClientRect();
          const stageBox = currentStage.getBoundingClientRect();
          if (canvasRect.width <= 0 || canvasRect.height <= 0) return;
          const left =
            canvasRect.left -
            stageBox.left +
            (event.x / currentViewport.logicalWidth) * canvasRect.width;
          const top =
            canvasRect.top -
            stageBox.top +
            (event.y / currentViewport.logicalHeight) * canvasRect.height;
          cursorSequenceRef.current += 1;
          setAgentCursor({
            phase: event.action === "move" ? "move" : "click",
            sequence: cursorSequenceRef.current,
            left,
            top,
          });
        },
        onError: (err) => {
          setLastError(err.message);
        },
        onConnectedChange: (nextConnected) => {
          setConnected(nextConnected);
          if (!nextConnected) {
            controlRef.current = null;
            setControl(null);
          }
        },
        onDisabled: () => {
          setConnected(false);
        },
        onUnavailable: (message) => {
          setUnavailableMessage(message);
          setConnected(false);
        },
        onUnauthorized: () => {
          const refusals = ++unauthorizedRef.current;
          if (refusals >= MAX_UNAUTHORIZED_REFUSALS) {
            setAccessDenied(true);
            return;
          }
          refreshTimer = setTimeout(
            () => refreshDesktopScreenStreamAccess(environmentId),
            refusals === 1 ? 0 : 1_000 * 2 ** (refusals - 1),
          );
        },
      },
    );

    clientRef.current = client;
    return () => {
      painter.stop();
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      pendingMoveRef.current = null;
      pressedButtonRef.current = null;
      client.stop();
      if (clientRef.current === client) clientRef.current = null;
      controlRef.current = null;
      setControl(null);
      setConnected(false);
      setHasFrame(false);
      setUnavailableMessage(null);
      setLastError(null);
    };
  }, [access, canvasNode, environmentId, shouldStream]);

  const mapPointerToLogical = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    const currentViewport = viewportRef.current;
    if (!canvas || !currentViewport) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const normX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      x: Math.round(normX * currentViewport.logicalWidth),
      y: Math.round(normY * currentViewport.logicalHeight),
      displayId: currentViewport.displayId,
    };
  };

  const releaseHeldInputs = () => {
    const held = pressedButtonRef.current;
    pressedButtonRef.current = null;
    if (controlRef.current?.controller !== "you") return;
    if (held) {
      clientRef.current?.send({
        type: "mouse",
        action: "up",
        x: held.x,
        y: held.y,
        button: held.button,
        displayId: held.displayId,
      });
    }
    clientRef.current?.send({ type: "releaseAll" });
  };

  const handleTakeControl = () => {
    clientRef.current?.send({ type: "takeControl" });
    canvasRef.current?.focus({ preventScroll: true });
  };

  const handleHandBack = () => {
    releaseHeldInputs();
    clientRef.current?.send({ type: "handBack" });
  };

  const handleReconnect = () => {
    unauthorizedRef.current = 0;
    setAccessDenied(false);
    setUnavailableMessage(null);
    setLastError(null);
    refreshDesktopScreenStreamAccess(environmentId);
  };

  const handleRecheckPermissions = () => {
    setLastError(null);
    if (!clientRef.current?.send({ type: "recheckPermissions" })) {
      handleReconnect();
    }
  };

  const handleEnableRemoteScreen = () => {
    if (!canWriteSettings || enabling) return;
    setEnabling(true);
    void updateSettings({
      environmentId,
      input: { patch: { desktopScreenEnabled: true } },
    }).then(
      () => setEnabling(false),
      () => setEnabling(false),
    );
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const currentControl = controlRef.current;
    if (!currentControl?.canOperate) return;
    event.currentTarget.focus({ preventScroll: true });
    if (currentControl.controller !== "you") {
      // First click acquires control without clicking blindly into the remote OS.
      clientRef.current?.send({ type: "takeControl" });
      return;
    }
    const point = mapPointerToLogical(event.clientX, event.clientY);
    if (!point) return;
    const button = mouseButtonFromDom(event.button);
    pressedButtonRef.current = { button, x: point.x, y: point.y, displayId: point.displayId };
    event.currentTarget.setPointerCapture(event.pointerId);
    const modifiers = modifiersFromEvent(event);
    clientRef.current?.send({
      type: "mouse",
      action: "down",
      x: point.x,
      y: point.y,
      button,
      ...(modifiers.length > 0 ? { modifiers } : {}),
      displayId: point.displayId,
    });
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (controlRef.current?.controller !== "you") return;
    if (!pressedButtonRef.current) return;
    const point = mapPointerToLogical(event.clientX, event.clientY);
    pressedButtonRef.current = null;
    if (!point) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const modifiers = modifiersFromEvent(event);
    clientRef.current?.send({
      type: "mouse",
      action: "up",
      x: point.x,
      y: point.y,
      button: mouseButtonFromDom(event.button),
      ...(modifiers.length > 0 ? { modifiers } : {}),
      displayId: point.displayId,
    });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (controlRef.current?.controller !== "you") return;
    const point = mapPointerToLogical(event.clientX, event.clientY);
    if (!point) return;
    if (pressedButtonRef.current) {
      pressedButtonRef.current = { ...pressedButtonRef.current, x: point.x, y: point.y };
    }
    pendingMoveRef.current = { x: point.x, y: point.y };
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null;
      const latest = pendingMoveRef.current;
      pendingMoveRef.current = null;
      const currentViewport = viewportRef.current;
      if (!latest || !currentViewport || controlRef.current?.controller !== "you") return;
      clientRef.current?.send({
        type: "mouse",
        action: "move",
        x: latest.x,
        y: latest.y,
        displayId: currentViewport.displayId,
      });
    });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (controlRef.current?.controller !== "you") return;
    event.preventDefault();
    event.stopPropagation();
    const modifiers = modifiersFromEvent(event);
    clientRef.current?.send({
      type: "key",
      action: "down",
      key: event.key,
      ...(modifiers.length > 0 ? { modifiers } : {}),
    });
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (controlRef.current?.controller !== "you") return;
    event.preventDefault();
    event.stopPropagation();
    const modifiers = modifiersFromEvent(event);
    clientRef.current?.send({
      type: "key",
      action: "up",
      key: event.key,
      ...(modifiers.length > 0 ? { modifiers } : {}),
    });
  };

  if (!capabilitySupported) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <Monitor className="size-8 text-muted-foreground" />
        <div className="max-w-sm space-y-1">
          <p className="text-sm font-medium">
            <T>Remote screen is not available</T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>Update this environment&apos;s T3 Code server to view and control its screen.</T>
          </p>
        </div>
      </div>
    );
  }

  if (!enabled) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
        <Monitor className="size-8 text-muted-foreground" />
        <div className="max-w-sm space-y-1.5">
          <p className="text-sm font-medium">
            <T>Remote screen is turned off</T>
          </p>
          <p className="text-xs text-muted-foreground">
            {environmentLabel ? (
              <T>
                Enable Remote screen for <Var>{environmentLabel}</Var> to watch its desktop live,
                take control at any time, and allow full-access agents to operate desktop apps.
              </T>
            ) : (
              <T>
                Enable Remote screen for this machine to watch its desktop live, take control at any
                time, and allow full-access agents to operate desktop apps.
              </T>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canWriteSettings ? (
            <Button size="sm" disabled={enabling} onClick={() => void handleEnableRemoteScreen()}>
              {enabling ? <Spinner className="size-3.5" /> : <Monitor className="size-3.5" />}
              <T>Enable Remote screen</T>
            </Button>
          ) : null}
          <Button size="sm" variant="outline" render={<Link to="/settings/labs" />}>
            <T>Open Labs settings</T>
          </Button>
        </div>
      </div>
    );
  }

  const screenRecordingDenied = permissions?.screenRecording === "denied";
  const accessibilityDenied = permissions?.accessibility === "denied";
  const activeDisplay =
    displays.find((display) => display.id === (activeDisplayId ?? viewport?.displayId)) ??
    displays[0] ??
    null;

  const statusBadge = accessDenied
    ? { label: gt`Access refused`, tone: "text-warning", icon: ShieldAlert }
    : screenRecordingDenied
      ? { label: gt`Permission required`, tone: "text-warning", icon: ShieldAlert }
      : unavailableMessage
        ? { label: gt`Unavailable`, tone: "text-warning", icon: AlertTriangle }
        : !connected
          ? { label: gt`Connecting…`, tone: "text-muted-foreground", icon: Spinner }
          : control?.controller === "you"
            ? { label: gt`You have control`, tone: "text-primary", icon: Hand }
            : control?.controller === "agent"
              ? { label: gt`Agent has control`, tone: "text-warning", icon: Bot }
              : control?.controller === "another-viewer"
                ? {
                    label: gt`Another viewer has control`,
                    tone: "text-muted-foreground",
                    icon: Eye,
                  }
                : { label: gt`Watching`, tone: "text-muted-foreground", icon: Eye };

  const StatusIcon = statusBadge.icon;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn("inline-flex items-center gap-1.5 text-xs font-medium", statusBadge.tone)}
          >
            <StatusIcon className="size-3.5 shrink-0" />
            <span className="truncate">{statusBadge.label}</span>
          </span>
          {environmentLabel ? (
            <span className="hidden truncate text-xs text-muted-foreground sm:inline">
              · {environmentLabel}
            </span>
          ) : null}
          {displays.length > 1 ? (
            <Select
              value={activeDisplay?.id ?? null}
              onValueChange={(value) => {
                if (!value) return;
                clientRef.current?.send({
                  type: "selectDisplay",
                  displayId: value as DesktopDisplayId,
                });
              }}
            >
              <SelectTrigger size="sm" className="w-44" aria-label={gt`Display`}>
                <SelectValue>
                  {(value: string | null) => {
                    const match = displays.find((item) => item.id === value);
                    return match
                      ? `${match.name} (${match.logicalWidth}×${match.logicalHeight})`
                      : gt`Display`;
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="start">
                {displays.map((display) => (
                  <SelectItem key={display.id} value={display.id}>
                    {display.name} ({display.logicalWidth}×{display.logicalHeight})
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!screenRecordingDenied && !unavailableMessage && !accessDenied ? (
            control?.controller === "you" ? (
              <Button size="xs" variant="outline" onClick={handleHandBack}>
                <Undo2 className="size-3" />
                <T>Hand back</T>
              </Button>
            ) : control?.canOperate ? (
              <Button
                size="xs"
                variant={control.controller === "agent" ? "default" : "outline"}
                onClick={handleTakeControl}
              >
                <Hand className="size-3" />
                <T>Take control</T>
              </Button>
            ) : null
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Reconnect screen stream`}
            onClick={handleReconnect}
          >
            <RefreshCw className="size-3.5" />
          </Button>
        </div>
      </div>

      {accessibilityDenied && !screenRecordingDenied ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-3 py-1.5 text-xs text-warning-foreground">
          <span className="flex items-center gap-1.5">
            <ShieldAlert className="size-3.5 shrink-0" />
            <T>
              Accessibility permission is not granted on this Mac. You can watch, but mouse and
              keyboard control require System Settings → Privacy &amp; Security → Accessibility.
            </T>
          </span>
        </div>
      ) : null}

      {lastError && !unavailableMessage ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          <span className="flex items-center gap-1.5 truncate">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="truncate">{lastError}</span>
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Dismiss`}
            onClick={() => setLastError(null)}
          >
            <X className="size-3" />
          </Button>
        </div>
      ) : null}

      <div
        ref={stageRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/95 p-2 select-none"
      >
        {accessDenied ? (
          <div className="flex max-w-sm flex-col items-center gap-3 text-center text-white/90">
            <ShieldAlert className="size-7 text-warning" />
            <p className="text-sm font-medium">
              <T>Screen stream access was refused</T>
            </p>
            <Button size="sm" variant="outline" onClick={handleReconnect}>
              <RefreshCw className="size-3.5" />
              <T>Retry</T>
            </Button>
          </div>
        ) : screenRecordingDenied ? (
          <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-white/15 bg-black/70 p-5 text-center text-white">
            <ShieldAlert className="size-8 text-warning" />
            <p className="text-sm font-medium">
              <T>Screen Recording permission required</T>
            </p>
            <p className="text-xs text-white/75">
              <T>
                Grant Screen Recording (and Accessibility for control) to T3 Code in macOS System
                Settings → Privacy &amp; Security, then reconnect.
              </T>
            </p>
            <Button size="sm" variant="outline" onClick={handleRecheckPermissions}>
              <RefreshCw className="size-3.5" />
              <T>Check permissions again</T>
            </Button>
          </div>
        ) : unavailableMessage ? (
          <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-white/15 bg-black/70 p-5 text-center text-white">
            <AlertTriangle className="size-7 text-warning" />
            <p className="text-sm font-medium">
              <T>Remote screen driver unavailable</T>
            </p>
            <p className="text-xs text-white/75 break-words">{unavailableMessage}</p>
            <Button size="sm" variant="outline" onClick={handleReconnect}>
              <RefreshCw className="size-3.5" />
              <T>Retry</T>
            </Button>
          </div>
        ) : null}

        <canvas
          ref={attachCanvas}
          tabIndex={0}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={releaseHeldInputs}
          onPointerMove={handlePointerMove}
          onBlur={releaseHeldInputs}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onContextMenu={(event) => event.preventDefault()}
          className={cn(
            "max-h-full max-w-full rounded-sm object-contain outline-none",
            !hasFrame && "hidden",
            control?.controller === "you"
              ? "cursor-default ring-2 ring-primary/70"
              : control?.controller === "agent"
                ? "cursor-pointer ring-2 ring-warning/60"
                : control?.canOperate
                  ? "cursor-pointer"
                  : "cursor-default",
          )}
        />

        {!hasFrame && !accessDenied && !screenRecordingDenied && !unavailableMessage ? (
          <div className="flex flex-col items-center gap-2 text-xs text-white/70">
            <Spinner className="size-5" />
            <span>
              <T>Starting live screen stream…</T>
            </span>
          </div>
        ) : null}

        {agentCursor && hasFrame ? (
          <AgentCursorMark
            phase={agentCursor.phase}
            sequence={agentCursor.sequence}
            left={agentCursor.left}
            top={agentCursor.top}
            controller={
              control?.mode === "agent" ? "agent" : control?.mode === "human" ? "human" : "none"
            }
          />
        ) : null}
      </div>
    </div>
  );
}

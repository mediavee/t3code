import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";

// The tmux/screen/Zellij keys name the multiplexer pane that launched the server,
// so inheriting them points multiplexer-aware tools at that unrelated pane.
const INTERNAL_ENV_KEYS = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);

/** T3's own variables (ports, tokens, launcher context) that a user's command must not inherit. */
export function isInternalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  return (
    normalizedKey.startsWith("T3CODE_") ||
    normalizedKey.startsWith("VITE_") ||
    INTERNAL_ENV_KEYS.has(normalizedKey)
  );
}

export function scrubInternalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return stripAppImageRuntimeEnv(
    Object.fromEntries(Object.entries(env).filter(([key]) => !isInternalEnvKey(key))),
  );
}

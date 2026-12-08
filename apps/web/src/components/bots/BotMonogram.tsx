import { botMonogram } from "@t3tools/client-runtime/state/bots";

import { cn } from "../../lib/utils";

/** Neutral rounded-square monogram matching project favicon geometry (no robot icons or rainbow gradients). */
export function BotMonogram({
  name,
  handle,
  size = "sm",
  className,
}: {
  readonly name: string;
  readonly handle: string;
  readonly size?: "sm" | "md";
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-[25%] bg-sidebar-row-hover font-medium tracking-tight text-sidebar-foreground select-none",
        size === "md" ? "size-6 text-xs" : "size-4 text-3xs",
        className,
      )}
    >
      {botMonogram(name, handle)}
    </span>
  );
}

import { cn } from "../lib/utils";

/** Bare static 24-slot inline SVG sparkline with no background box or animation. */
export function MachineLoadSparkline({
  values,
  tone = null,
  label,
  className,
}: {
  readonly values: ReadonlyArray<number | null>;
  readonly tone?: "warning" | "error" | null;
  readonly label: string;
  readonly className?: string;
}) {
  const slots = 24;
  const width = 72;
  const height = 14;
  const padY = 1.5;
  const usableHeight = height - padY * 2;
  const startSlot = Math.max(0, slots - values.length);
  const points: Array<string> = [];

  for (let index = 0; index < values.length; index += 1) {
    const raw = values[index];
    if (raw === null || raw === undefined || !Number.isFinite(raw)) continue;
    const clamped = Math.max(0, Math.min(1, raw));
    const slot = startSlot + index;
    const x = ((slot / (slots - 1)) * width).toFixed(1);
    const y = (padY + (1 - clamped) * usableHeight).toFixed(1);
    points.push(`${x},${y}`);
  }

  if (points.length < 2) return null;

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      className={cn(
        "h-3.5 w-18 shrink-0 overflow-visible",
        tone === "error"
          ? "text-destructive"
          : tone === "warning"
            ? "text-warning"
            : "text-muted-foreground/75",
        className,
      )}
    >
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth={1.35}
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points.join(" ")}
      />
    </svg>
  );
}

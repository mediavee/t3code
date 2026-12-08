import { cn } from "../lib/utils";

export interface SparklineSample {
  readonly sampledAt: number;
  readonly value: number | null;
}

/** Bare static inline SVG sparkline plotted proportionally by timestamp with clean null gaps. */
export function MachineLoadSparkline({
  samples,
  tone = null,
  label,
  className,
}: {
  readonly samples: ReadonlyArray<SparklineSample>;
  readonly tone?: "warning" | "error" | null;
  readonly label: string;
  readonly className?: string;
}) {
  const width = 72;
  const height = 14;
  const padY = 1.5;
  const usableHeight = height - padY * 2;
  if (samples.length < 2) return null;

  const firstTs = samples[0]?.sampledAt ?? 0;
  const lastTs = samples.at(-1)?.sampledAt ?? firstTs;
  const span = lastTs - firstTs;

  const segments: Array<Array<string>> = [];
  let currentSegment: Array<string> = [];
  let validCount = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    if (sample.value === null || !Number.isFinite(sample.value)) {
      if (currentSegment.length >= 2) segments.push(currentSegment);
      currentSegment = [];
      continue;
    }
    validCount += 1;
    const clamped = Math.max(0, Math.min(1, sample.value));
    const ratio = span > 0 ? (sample.sampledAt - firstTs) / span : index / (samples.length - 1);
    const x = (Math.max(0, Math.min(1, ratio)) * width).toFixed(1);
    const y = (padY + (1 - clamped) * usableHeight).toFixed(1);
    currentSegment.push(`${x} ${y}`);
  }
  if (currentSegment.length >= 2) segments.push(currentSegment);
  if (validCount < 2 || segments.length === 0) return null;

  const pathData = segments
    .map(
      (segment) =>
        `M ${segment[0]} ${segment
          .slice(1)
          .map((pt) => `L ${pt}`)
          .join(" ")}`,
    )
    .join(" ");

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
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth={1.35}
        strokeLinecap="round"
        strokeLinejoin="round"
        d={pathData}
      />
    </svg>
  );
}

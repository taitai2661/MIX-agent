import { Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * The app's only spinner.
 *
 * It replaces two mechanisms that ran at different speeds: Tailwind's
 * `animate-spin` (1s) and a local `.spin` keyframe (900ms), both of which
 * appeared in the same view. The icon is *replaced* rather than overlaid so
 * that callers no longer have to hand-roll a conditional — a `<RefreshCw>` that
 * spins when a mutation is pending was open-coded in eight places.
 *
 * Only 12 (inline, beside same-size text) and 13 (the default, standalone) are
 * allowed; other values snap to the closer of the two. Pass `label` whenever a
 * spinner is used on its own — the icon then becomes a `role="status"` with an
 * accessible name. Without a label it is decorative because visible text
 * nearby already says what is loading.
 */
export function Spinner({
  size = 13,
  className,
  label,
}: {
  size?: number;
  className?: string;
  /** Announced to screen readers. Defaults to nothing (`aria-hidden`): callers
   *  that need it should already have visible text nearby, e.g. "読み込み中…". */
  label?: string;
}) {
  const glyphSize = size === 12 ? 12 : 13;
  return (
    <Loader2
      size={glyphSize}
      className={cn("shrink-0 animate-spin text-faint", className)}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? "status" : undefined}
    />
  );
}

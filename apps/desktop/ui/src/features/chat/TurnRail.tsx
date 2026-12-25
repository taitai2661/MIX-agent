import { cn } from "@/lib/cn";

export function TurnRail({
  live = false,
  blocked = false,
}: {
  /** A run is streaming into this assistant turn. */
  live?: boolean;
  /** The run is waiting on the user (approval, question, budget decision). */
  blocked?: boolean;
}) {
  return (
    <div aria-hidden="true" className="relative w-4 shrink-0 self-stretch">
      <span
        className={cn(
          "absolute top-1 left-1/2 grid size-2.5 -translate-x-1/2 place-items-center rounded-full border-2 bg-bg",
          blocked ? "border-warning" : live ? "border-brand" : "border-fg/35",
        )}
      >
        {live && !blocked && (
          <span className="absolute -inset-[3px] rounded-full border border-brand/40 animate-mix-pulse motion-reduce:animate-none" />
        )}
      </span>
    </div>
  );
}

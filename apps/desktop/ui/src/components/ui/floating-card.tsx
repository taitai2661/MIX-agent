/// The one shell for floating, input-anchored surfaces (mention and slash
/// completions). Keeping elevation, radius, animation and z-index here stops
/// each popover from inventing its own stack level or shadow.

import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/cn";

export function FloatingCard({
  className,
  ...props
}: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "animate-fade rounded-xl bg-elevated p-1 shadow-float z-50",
        className,
      )}
    />
  );
}

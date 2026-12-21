import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";

const badgeVariants = cva(
  [
    "inline-flex items-center gap-1 rounded-md border font-medium",
    "whitespace-nowrap select-none tabular-nums",
  ],
  {
    variants: {
      tone: {
        // `border-line` (8% ink) all but disappears on `bg-surface` in light
        // mode: the chip and the card behind it are the same near-white. The
        // stronger hairline is what keeps a neutral chip reading as a shape
        // instead of a smudge of text. Tones that carry a soft fill already
        // have their own edge and keep the normal one.
        neutral: "border-line-strong bg-inset text-muted",
        // Text on a *soft* fill uses the dedicated `*-on-soft` tokens: the
        // regular accent colour was only ~4:1 against the tinted background in
        // light mode, while the on-soft pair is tuned for that exact surface.
        brand: "border-transparent bg-brand-soft text-brand-on-soft",
        success: "border-transparent bg-success-soft text-success-on-soft",
        warning: "border-transparent bg-warning-soft text-warning-on-soft",
        danger: "border-transparent bg-danger-soft text-danger-on-soft",
        info: "border-transparent bg-info-soft text-info-on-soft",
      },
      size: {
        sm: "h-4 px-1 text-2xs",
        md: "h-5 px-1.5 text-xs",
      },
    },
    defaultVariants: { tone: "neutral", size: "md" },
  },
);

export interface BadgeProps
  extends React.ComponentProps<"span">,
    VariantProps<typeof badgeVariants> {
  asChild?: boolean;
}

export function Badge({
  className,
  tone,
  size,
  asChild = false,
  ...props
}: BadgeProps) {
  const Comp = asChild ? Slot : "span";
  return (
    <Comp className={cn(badgeVariants({ tone, size }), className)} {...props} />
  );
}

export { badgeVariants };

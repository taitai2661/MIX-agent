import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef } from "react";
import { cn } from "@/lib/cn";

const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-1.5 whitespace-nowrap",
    "rounded-md font-medium select-none cursor-pointer",
    "transition-[background-color,border-color,color,box-shadow,transform] duration-(--duration-feedback) ease-(--ease)",
    // The focus ring itself lives in tokens.css as a global `:focus-visible`
    // rule, so it is deliberately *not* restated here. That rule applies to
    // every natively focusable element, which is why the hand-copied
    // `focus-visible:outline-2 …` strings that used to sit on a dozen call
    // sites could be deleted outright.
    "disabled:pointer-events-none disabled:opacity-45 disabled:cursor-not-allowed",
    "aria-disabled:opacity-45",
    // The one definition of "this option is picked". Six call sites used to
    // open-code this exact string on a `<Button>`, and another three spelled the
    // same state `bg-active` or with no border at all.
    "aria-pressed:bg-brand-soft aria-pressed:border-brand aria-pressed:text-brand",
  ],
  {
    variants: {
      variant: {
        default: [
          "bg-surface text-fg border border-line shadow-xs",
          "hover:bg-inset hover:border-line-strong active:scale-[0.98] active:shadow-none",
        ],
        // Chat-style chrome: the primary action is ink on the neutral ramp.
        // The accent stays for selection, focus and the one send control that
        // explicitly asks for `bg-brand`, so blue keeps a single clear job.
        primary:
          "bg-fg text-bg hover:bg-fg/90 active:scale-[0.98] active:shadow-none",
        // `on-solid`, not a literal `white`: in dark mode every solid fill in
        // the palette is a light tint, so text on top of one has to be dark.
        danger:
          "bg-danger text-on-solid shadow-xs hover:opacity-90 active:scale-[0.98] active:shadow-none",
        // The destructive *quiet* action. Nine call sites were open-coding
        // `variant="ghost" className="text-danger hover:text-danger"`; as a
        // variant the danger tint is no longer optional, and it is a token
        // rather than a translucent overlay.
        "ghost-danger": "text-danger hover:bg-danger-soft hover:text-danger",
        ghost: "text-muted hover:bg-hover hover:text-fg active:bg-active",
        // A link is text on a surface, not a solid fill: `brand-text` is the
        // token tuned for that contrast (and flips with the theme).
        link: "text-brand-text underline-offset-4 hover:underline px-0 h-auto",
      },
      size: {
        xs: "h-6 px-2 text-2xs",
        sm: "h-8 px-3 text-xs",
        md: "h-control px-3.5 text-sm",
        lg: "h-10 px-5 text-sm",
        icon: "size-control shrink-0 p-0",
        "icon-sm": "size-6 shrink-0 p-0",
        "icon-xs": "size-5 shrink-0 p-0",
      },
    },
    defaultVariants: { variant: "default", size: "md" },
  },
);

export interface ButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "color">,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /**
   * Marks a toggle button. Sets `aria-pressed` and the shared selected styling,
   * so callers no longer hand-pick a className for the state.
   */
  selected?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    { className, variant, size, asChild = false, type, selected, ...props },
    ref,
  ) {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : (type ?? "button")}
        aria-pressed={selected}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    );
  },
);

export { buttonVariants };

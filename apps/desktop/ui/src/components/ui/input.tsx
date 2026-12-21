import { forwardRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "./button";

const control = [
  "w-full min-w-0 rounded-md border border-line bg-surface px-2.5 text-sm text-fg",
  "placeholder:text-faint",
  "transition-colors duration-(--duration-feedback) ease-(--ease)",
  "hover:border-line-strong",
  // The border carries focus, not a ring: a `focus:` rule (rather than
  // `focus-visible:`) is deliberate here because clicking into a field has to
  // say "you are in here" too. The ring uses the opaque focus token — a 15%
  // brand tint was invisible against the surface in both themes.
  "focus:border-brand focus:ring-2 focus:ring-focus-solid focus:outline-none",
  "disabled:opacity-45 disabled:cursor-not-allowed",
].join(" ");

export const Input = forwardRef<
  HTMLInputElement,
  React.ComponentProps<"input">
>(function Input({ className, ...props }, ref) {
  return (
    <input
      ref={ref}
      className={cn(control, "h-control", className)}
      {...props}
    />
  );
});

export const Textarea = forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<"textarea">
>(function Textarea({ className, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={cn(control, "min-h-16 resize-y py-1.5 leading-5", className)}
      {...props}
    />
  );
});

/**
 * Search box: leading icon, borderless input, optional trailing clear.
 *
 * The sidebar's thread filter hand-typed the whole control — including a copy of
 * `control`'s border, radius, padding and hover rule — and then had to opt its
 * own `focus-within:border-brand` in because a borderless inner input cannot
 * show focus on its own. The wrapper owns the border, the input owns the text.
 */
export const SearchField = forwardRef<
  HTMLInputElement,
  Omit<React.ComponentProps<"input">, "className"> & {
    icon?: ReactNode;
    onClear?: () => void;
    /** Only needed alongside `onClear`; required so the clear button always has
     *  an accessible name, which is the whole reason it is not a bare glyph. */
    clearLabel?: string;
  }
>(function SearchField({ icon, onClear, clearLabel, ...props }, ref) {
  return (
    <div
      className={cn(
        "flex h-control items-center gap-2 rounded-md border border-line bg-surface px-2.5",
        "transition-colors duration-(--duration-feedback) ease-(--ease) hover:border-line-strong",
        // The wrapper is what shows focus, since the input inside is borderless.
        // Same opaque token as the standalone controls: no more 15% tint.
        "focus-within:border-brand focus-within:ring-2 focus-within:ring-focus-solid",
      )}
    >
      {icon && <span className="shrink-0 text-faint">{icon}</span>}
      <input
        ref={ref}
        className="min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-faint"
        {...props}
      />
      {onClear && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClear}
          title={clearLabel}
          aria-label={clearLabel}
        >
          <X size={11} />
        </Button>
      )}
    </div>
  );
});

/**
 * Wraps a native `<select>`. Deliberately not a Radix listbox: the app has
 * ~15 of these inside a Tauri WebView, and native gives correct OS keyboard
 * handling and a real popup for free.
 *
 * The chevron used to be a `mask-image` on the `<select>` itself. A mask
 * clips the *whole* control, not just the arrow — in Chromium the field and
 * its selected value vanished and only the 12px arrow survived. It is now a
 * background image (theme-aware token in tokens.css), and the popup is made
 * opaque there too: WebKit draws a native `<select>` popup as a translucent
 * OS menu, so page content behind it showed through. See `.ui-select` in
 * tokens.css for both fixes.
 */
export const Select = forwardRef<
  HTMLSelectElement,
  React.ComponentProps<"select">
>(function Select({ className, ...props }, ref) {
  return (
    <select
      ref={ref}
      className={cn(
        control,
        "ui-select h-control cursor-pointer appearance-none pr-7 text-fg",
        "has-[option:checked]:text-fg",
        className,
      )}
      {...props}
    />
  );
});

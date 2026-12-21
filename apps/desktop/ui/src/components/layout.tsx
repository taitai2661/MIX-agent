import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  useId,
  type ReactElement,
  type ReactNode,
} from "react";
import { ArrowLeft, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { Button } from "./ui/button";

/** Scrollable page body for a top-level view (Projects, Agents, Schedules). */
export function Page({
  title,
  sub,
  actions,
  children,
  className,
}: {
  title?: string;
  sub?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const hasHeader = Boolean(title || sub || actions);
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)}>
      {hasHeader && (
        <header className="sticky top-0 z-10 flex shrink-0 items-center border-b border-line bg-bg-veil px-6 py-3.5 backdrop-blur-md">
          <div className="mx-auto flex w-full max-w-content items-center gap-3">
            <div className="min-w-0 flex-1">
              {title && (
                <h1 className="truncate text-lg font-medium tracking-tight text-fg">
                  {title}
                </h1>
              )}
              {sub && (
                <p className="mt-0.5 line-clamp-2 text-xs text-muted">{sub}</p>
              )}
            </div>
            {actions && (
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                {actions}
              </div>
            )}
          </div>
        </header>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-content flex-col gap-4 px-6 py-6">
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * The app's only card.
 *
 * A near-identical duplicate used to live in `components/ui/card.tsx` as
 * `Card`/`CardTitle`/`CardBody`, used by exactly one file. Its title slot was
 * forced on every consumer and the only place that wanted trailing content had
 * to bolt a `ml-auto` counter onto it — which is what the `action` slot is for.
 */
export function Card({
  id,
  title,
  icon,
  action,
  children,
  className,
  bodyClassName,
}: {
  /** Optional element id — a list that scrolls a row into view needs a target. */
  id?: string;
  title?: string;
  icon?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section
      id={id}
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xs",
        className,
      )}
    >
      {(title || action) && (
        <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
          {icon && <span className="shrink-0 text-faint">{icon}</span>}
          {title && (
            <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-fg">
              {title}
            </h3>
          )}
          {action}
        </div>
      )}
      <div className={cn("flex flex-col gap-3 p-4", bodyClassName)}>
        {children}
      </div>
    </section>
  );
}

/** Stacked group of cards, the standard body of a settings or list tab. */
export function Section({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={cn("flex flex-col gap-4", className)}>{children}</div>;
}

/** Label + control + optional hint, with consistent vertical rhythm.
 *
 *  With a label, a real `<label>` wraps both the visible text and the control
 *  and also points at it via `htmlFor`/`id`. The explicit pair is what assistive
 *  tech uses when a child component forwards `id` to a native field; keeping
 *  the wrapper means a custom control that ignores `id` still gets the implicit
 *  label association. The text is a `<span>`, **not** the `Label` component
 *  (Radix's `<label>`) — nesting one label inside another is invalid HTML and
 *  left the inner one pointing at nothing.
 *
 *  Without a label it is a plain `<div>`: several callers use this purely for
 *  the gap, and a wrapping label with no text would swallow the control's name
 *  rather than supply it. A control with only a `placeholder` gets that text as
 *  an explicit `aria-label` (unless it already has a name), so a label-less
 *  Field is never an unnamed field.
 *
 *  `mode="group"` is for controls that are not labelable (a `group` of toggle
 *  buttons, for example): the wrapper is a `<div>` and the visible text becomes
 *  the child's `aria-labelledby` instead of an implicit `<label>` association. */
export function Field({
  label,
  hint,
  children,
  className,
  mode = "label",
  id,
}: {
  label?: string;
  hint?: string;
  children: ReactNode;
  className?: string;
  mode?: "label" | "group";
  /** Optional explicit id for the labelled control; generated when omitted. */
  id?: string;
}) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = `${controlId}-hint`;
  const labelId = `${controlId}-label`;
  // One pass wires every association. Existing values from callers are kept
  // (and appended to) rather than replaced, so a field can be described by two
  // hints without either of them disappearing.
  let first = true;
  const wired = Children.map(children, (child) => {
    if (!isValidElement(child) || child.type === Fragment) return child;
    const props = child.props as {
      id?: string;
      placeholder?: string;
      "aria-label"?: string;
      "aria-labelledby"?: string;
      "aria-describedby"?: string;
    };
    const isFirst = first;
    first = false;
    const describedBy = hint
      ? [props["aria-describedby"], hintId].filter(Boolean).join(" ")
      : props["aria-describedby"];
    const labelledBy =
      mode === "group" && label
        ? [props["aria-labelledby"], labelId].filter(Boolean).join(" ")
        : props["aria-labelledby"];
    // A placeholder is an accessible-name fallback in HTML-AAM, but only a
    // last resort. Making it explicit keeps the name stable across browsers.
    const ariaLabel =
      !label &&
      !props["aria-label"] &&
      !labelledBy &&
      typeof props.placeholder === "string"
        ? props.placeholder
        : props["aria-label"];
    return cloneElement(
      child as ReactElement<{
        id?: string;
        "aria-label"?: string;
        "aria-labelledby"?: string;
        "aria-describedby"?: string;
      }>,
      {
        ...(isFirst && label && mode === "label" && !props.id
          ? { id: controlId }
          : {}),
        ...(describedBy ? { "aria-describedby": describedBy } : {}),
        ...(labelledBy ? { "aria-labelledby": labelledBy } : {}),
        ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
      },
    );
  });
  const control =
    label && mode === "group" ? (
      <div className="flex flex-col gap-1.5">
        <span
          id={labelId}
          className="text-xs font-medium text-muted select-none"
        >
          {label}
        </span>
        {wired}
      </div>
    ) : label ? (
      <label htmlFor={controlId} className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted select-none">
          {label}
        </span>
        {wired}
      </label>
    ) : (
      wired
    );
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {control}
      {/* Hints are `text-muted` everywhere (see docs/ui-conventions.md): the
          lighter `faint` tone is reserved for meta and timestamps. */}
      {hint && (
        <span id={hintId} className="text-xs text-muted">
          {hint}
        </span>
      )}
    </div>
  );
}

/** Horizontal run of controls with wrapping. */
export function Row({
  children,
  className,
  align = "center",
}: {
  children: ReactNode;
  className?: string;
  align?: "center" | "start" | "between" | "end";
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2",
        align === "start" && "items-start",
        align === "between" && "justify-between",
        align === "end" && "justify-end",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Bordered data table. `columns` are header cells; the row callback owns the body. */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  children,
  caption,
}: {
  columns: ReactNode[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  children: (row: T) => ReactNode;
  /** Hidden table name for screen readers; columns alone do not name a table. */
  caption?: string;
}) {
  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
      <table className="w-full border-collapse text-xs">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr className="border-b border-line bg-inset text-2xs text-muted">
            {columns.map((c, i) => (
              <th
                key={i}
                scope="col"
                className="px-3 py-2 text-start font-semibold whitespace-nowrap"
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row) => (
            <tr key={rowKey(row)} className="transition-colors hover:bg-hover">
              {children(row)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Shared cell padding so callers only supply content. */
export const td = "px-3 py-1.5 align-middle text-muted";
export const tdStrong = "px-3 py-1.5 align-middle font-medium text-fg";

/** A `<kbd>` in the keyboard-hint rows. Six of these appeared verbatim across
 *  the composer's hint bar and the transcript's welcome screen. */
export function Kbd({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <kbd
      className={cn(
        "rounded-md border border-line border-b-line-strong bg-surface px-1.5 py-px font-mono text-2xs text-muted shadow-xs",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

/** The one "this row is the current one" treatment.
 *
 *  Nav rows, list rows and the thread list all showed the same state with the
 *  same three utilities, copied by hand. Exported so a new list cannot drift
 *  into `bg-active` or a bare tint. */
export const SELECTED_ROW =
  "bg-brand-soft font-medium text-fg ring-1 ring-focus-solid/70 ring-inset";

/** Nav-style row: icon + label, with a selected state.
 *
 *  This exact utility string was pasted into the sidebar's nav, the sidebar's
 *  project list and the settings nav. The focus ring is not restated — the
 *  global `:focus-visible` rule in tokens.css covers it. */
export function NavRow({
  icon,
  children,
  selected = false,
  trailing,
  className,
  ...props
}: {
  icon?: ReactNode;
  children: ReactNode;
  selected?: boolean;
  trailing?: ReactNode;
  className?: string;
} & Omit<React.ComponentProps<"button">, "className" | "children">) {
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      className={cn(
        "flex h-row w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-sm",
        "text-muted transition-colors duration-(--duration-feedback) hover:bg-hover hover:text-fg active:bg-active",
        selected && SELECTED_ROW,
        className,
      )}
      {...props}
    >
      {icon && <span className="shrink-0 text-faint">{icon}</span>}
      <span className="min-w-0 flex-1 truncate text-start">{children}</span>
      {trailing}
    </button>
  );
}

/** Group heading above a sidebar/settings nav section. */
export function SectionLabel({
  children,
  trailing,
  className,
}: {
  children: ReactNode;
  trailing?: ReactNode;
  className?: string;
}) {
  return (
    <h2
      className={cn(
        "flex items-center gap-1 px-2.5 pb-1 pt-2 text-2xs font-medium text-faint",
        className,
      )}
    >
      <span className="truncate">{children}</span>
      {trailing}
    </h2>
  );
}

/** A selectable row inside a list, sized by the shared `--row` height. */
export function ListRow({
  children,
  selected = false,
  className,
  ...props
}: {
  children: ReactNode;
  selected?: boolean;
  className?: string;
} & Omit<React.ComponentProps<"button">, "className" | "children">) {
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex h-row w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start",
        "text-muted transition-colors duration-(--duration-feedback) hover:bg-hover hover:text-fg active:bg-active",
        selected && SELECTED_ROW,
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

/** Header row of a side panel: icon, title, optional trailing controls, close.
 *
 * Every right-hand surface retyped this — the height, the border, the back
 * arrow, and the close button together with its translated label and
 * `aria-label`. Four copies of the same button is four chances for one of them
 * to lose its accessible name.
 */
/**
 * Scroll body of a right-hand panel, exported so every panel scrolls, pads and
 * gaps identically. `stable-scroll` reserves the scrollbar gutter: without it a
 * panel's content shifted sideways the moment a scrollbar appeared.
 */
export const PANEL_BODY =
  "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto stable-scroll p-3 [&>*]:shrink-0";

export function PanelHeader({
  icon,
  title,
  onClose,
  onBack,
  trailing,
  titleClass = "font-mono text-xs",
  className,
}: {
  icon: ReactNode;
  title: string;
  onClose: () => void;
  onBack?: () => void;
  /** Controls between the title and the close button (badges, refresh, …). */
  trailing?: ReactNode;
  titleClass?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex h-titlebar shrink-0 items-center gap-1.5 border-b border-line bg-bg-veil px-3 backdrop-blur-md",
        className,
      )}
    >
      {onBack ? (
        <Button
          variant="ghost"
          size="icon-sm"
          title={t("戻る")}
          aria-label={t("戻る")}
          onClick={onBack}
        >
          <ArrowLeft size={14} />
        </Button>
      ) : (
        <span className="shrink-0 text-faint">{icon}</span>
      )}
      <span
        className={cn("min-w-0 flex-1 truncate text-fg", titleClass)}
        title={title}
      >
        {title}
      </span>
      {trailing}
      <Button
        variant="ghost"
        size="icon-sm"
        title={t("閉じる")}
        aria-label={t("閉じる")}
        onClick={onClose}
      >
        <X size={14} />
      </Button>
    </div>
  );
}

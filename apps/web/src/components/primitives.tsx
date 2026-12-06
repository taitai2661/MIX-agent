import type {
  ButtonHTMLAttributes,
  HTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  TextareaHTMLAttributes,
} from "react";
import clsx from "clsx";

/**
 * The small set of controls shared by both editions of MIX agent. The class
 * names are the same as the desktop app's Tailwind roles; the styling lives in
 * `style.css` next to the canonical tokens. Features add layout classes, never
 * a second definition of a control's chrome.
 */

export function Card({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={clsx("card", className)} {...props}>
      {children}
    </div>
  );
}

export function Input({
  className,
  ...props
}: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={clsx("ui-input", className)} {...props} />;
}

export function Textarea({
  className,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={clsx("ui-textarea", className)} {...props} />;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div className="ui-segmented" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Keyboard shortcuts use the same keycap in the desktop titlebar and here. */
export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ui-kbd">{children}</kbd>;
}

/** One status vocabulary: a quiet dot whose colour always means a state. */
export function StatusDot({
  tone = "idle",
}: {
  tone?: "idle" | "live" | "warning" | "danger";
}) {
  return <span className="status-dot" data-tone={tone} aria-hidden="true" />;
}

export function IconButton({
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button className={clsx("button icon", className)} {...props}>
      {children}
    </button>
  );
}

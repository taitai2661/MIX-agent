import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@/components/button";
import { ja } from "@/app/strings";
import { t } from "@/app/i18n";

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Open dialogs in mount order. Only the last one handles Escape / Tab. */
const openDialogPanels: HTMLElement[] = [];

export function trapFocus(
  panel: HTMLElement,
  event: { shiftKey: boolean; preventDefault: () => void },
) {
  const focusable = panel.querySelectorAll<HTMLElement>(FOCUSABLE);
  if (!focusable.length) return;
  const first = focusable[0],
    last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Make everything outside the dialog inert. Modals are rendered inline (not
 * portalled), so walk from the backdrop up to `body` and inert each sibling
 * subtree. Elements already inert are left alone, which keeps nested dialogs
 * from un-inerting their parent when the top one closes.
 */
function inertBackground(panel: HTMLElement): () => void {
  const backdrop = panel.closest<HTMLElement>('[role="presentation"]') ?? panel;
  const inerted: HTMLElement[] = [];
  let node: HTMLElement = backdrop;
  while (node && node !== document.body) {
    const parent = node.parentElement;
    if (!parent) break;
    for (const child of Array.from(parent.children)) {
      if (child === node || !(child instanceof HTMLElement)) continue;
      if (child.hasAttribute("inert")) continue;
      child.setAttribute("inert", "");
      inerted.push(child);
    }
    node = parent;
  }
  return () => {
    for (const child of inerted) child.removeAttribute("inert");
  };
}

export function useModalDialog<T extends HTMLElement>(
  panelRef: RefObject<T | null>,
  onCancel: () => void,
) {
  // Keep the latest handler without re-running the focus effect on every
  // parent render (typing in a controlled field used to steal focus).
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const restoreInert = inertBackground(panel);
    openDialogPanels.push(panel);
    const isTopmost = () =>
      openDialogPanels[openDialogPanels.length - 1] === panel;
    const preferred =
      panel.querySelector<HTMLElement>("[data-autofocus]") ??
      panel.querySelector<HTMLElement>(FOCUSABLE);
    preferred?.focus();
    const keydown = (event: globalThis.KeyboardEvent) => {
      // A document-level handler must not let a background dialog react to a
      // key meant for the dialog on top of it.
      if (!isTopmost()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        cancelRef.current();
      } else if (event.key === "Tab") {
        trapFocus(panel, event);
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("keydown", keydown);
      const index = openDialogPanels.lastIndexOf(panel);
      if (index >= 0) openDialogPanels.splice(index, 1);
      restoreInert();
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [panelRef]);
}

function ModalFrame({
  panelRef,
  title,
  onMouseDown,
  children,
}: {
  panelRef: RefObject<HTMLDivElement | null>;
  title: string;
  onMouseDown: (e: MouseEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={onMouseDown}
    >
      <div
        ref={panelRef}
        className="modal-panel card form-grid"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        {children}
      </div>
    </div>
  );
}

export function ConfirmModal({
  title,
  message,
  confirmLabel,
  cancelLabel,
  tone = "default",
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  /** Explicit action label ("削除", "移動"…). "確認" is too generic for a
   *  destructive dialog and gives no hint about what Enter will do. */
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useModalDialog(panelRef, () => cancelRef.current());
  return (
    <ModalFrame
      panelRef={panelRef}
      title={title}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <h2>{title}</h2>
      <p>{message}</p>
      <div className="form-actions">
        <Button
          variant={tone === "danger" ? "destructive" : "default"}
          onClick={() => {
            onConfirm();
            onCancel();
          }}
        >
          {confirmLabel ?? t(ja.approve)}
        </Button>
        <Button data-autofocus variant="ghost" type="button" onClick={onCancel}>
          {cancelLabel ?? t(ja.cancel)}
        </Button>
      </div>
    </ModalFrame>
  );
}

/** Button that owns its destructive confirmation, so a call site cannot forget
 *  the dialog (the old inline `if (!confirm(...))` pattern). */
export function ConfirmButton({
  title,
  message,
  confirmLabel,
  tone = "danger",
  onConfirm,
  children,
  ...props
}: ComponentProps<typeof Button> & {
  title: string;
  message: string;
  confirmLabel?: string;
  tone?: "default" | "danger";
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button {...props} onClick={() => setOpen(true)}>
        {children}
      </Button>
      {open && (
        <ConfirmModal
          title={title}
          message={message}
          confirmLabel={confirmLabel}
          tone={tone}
          onConfirm={onConfirm}
          onCancel={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function PromptModal({
  title,
  defaultValue = "",
  onConfirm,
  onCancel,
}: {
  title: string;
  defaultValue?: string;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(defaultValue);
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useModalDialog(panelRef, () => cancelRef.current());
  return (
    <ModalFrame
      panelRef={panelRef}
      title={title}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          onConfirm(value);
        }}
      >
        <h2>{title}</h2>
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          data-autofocus
        />
        <div className="form-actions">
          <Button type="submit">{t(ja.confirm)}</Button>
          <Button variant="ghost" type="button" onClick={onCancel}>
            {t(ja.cancel)}
          </Button>
        </div>
      </form>
    </ModalFrame>
  );
}

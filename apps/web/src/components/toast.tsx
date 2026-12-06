import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { CheckCircle2, AlertTriangle, Info, X, XCircle } from "lucide-react";
import { t } from "@/app/i18n";

export type ToastType = "success" | "error" | "warning" | "info";

export interface Toast {
  id: string;
  type: ToastType;
  title: string;
  message?: string;
  duration?: number;
}

interface ToastContextValue {
  toasts: Toast[];
  addToast: (toast: Omit<Toast, "id">) => void;
  removeToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) throw new Error("useToast must be used within ToastProvider");
  return context;
}

const toastConfig: Record<
  ToastType,
  { icon: typeof CheckCircle2; className: string }
> = {
  success: { icon: CheckCircle2, className: "toast-success" },
  error: { icon: XCircle, className: "toast-error" },
  warning: { icon: AlertTriangle, className: "toast-warning" },
  info: { icon: Info, className: "toast-info" },
};

const DEFAULT_DURATION = 3000;
const ERROR_DURATION = 7000;

function ToastRow({
  toast,
  onRemove,
}: {
  toast: Toast;
  onRemove: (id: string) => void;
}) {
  // Only errors interrupt; status toasts are polite. Undo/dismiss affordances
  // need time to be read and clicked, so the timer pauses while the pointer or
  // keyboard focus is on the row (WCAG 2.2.1) and restarts from full on Leave.
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const duration =
      toast.duration ??
      (toast.type === "error" ? ERROR_DURATION : DEFAULT_DURATION);
    const timer = window.setTimeout(() => onRemove(toast.id), duration);
    return () => window.clearTimeout(timer);
  }, [onRemove, paused, toast.duration, toast.id, toast.type]);

  const config = toastConfig[toast.type];
  const Icon = config.icon;
  return (
    <div
      className={`toast ${config.className}`}
      role={toast.type === "error" ? "alert" : "status"}
      aria-atomic="true"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setPaused(false);
        }
      }}
    >
      <Icon size={18} />
      <div className="toast-content">
        <b>{toast.title}</b>
        {toast.message && <p>{toast.message}</p>}
      </div>
      <button
        type="button"
        className="toast-close"
        aria-label={t("閉じる")}
        onClick={() => onRemove(toast.id)}
      >
        <X size={14} />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const addToast = useCallback((toast: Omit<Toast, "id">) => {
    setToasts((prev) => [...prev, { ...toast, id: crypto.randomUUID() }]);
  }, []);

  return (
    <ToastContext.Provider value={{ toasts, addToast, removeToast }}>
      {children}
      <div className="toast-container" role="region" aria-label={t("通知")}>
        {toasts.map((toast) => (
          <ToastRow key={toast.id} toast={toast} onRemove={removeToast} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

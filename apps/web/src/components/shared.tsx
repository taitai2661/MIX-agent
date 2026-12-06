import { api, type Row } from "@/app/api";
import { t } from "@/app/i18n";
import { useQuery } from "@tanstack/react-query";
import { CircleHelp } from "lucide-react";
import { type ReactNode } from "react";
import { ErrorBox } from "./error-box";

export function useRows<T = Row>(path: string) {
  return useQuery<T[]>({
    queryKey: [path],
    queryFn: ({ signal }) => api(path, "GET", undefined, undefined, { signal }),
  });
}

export { ErrorBox };
export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="empty">
      <CircleHelp size={25} />
      <p>{children}</p>
    </div>
  );
}
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
export function Title({
  title,
  sub,
  action,
}: {
  title: string;
  sub: string;
  action?: ReactNode;
}) {
  return (
    <div className="page-title">
      <div>
        <p className="eyebrow">{t("ワークスペース")}</p>
        <h1>{title}</h1>
        <p>{sub}</p>
      </div>
      {action}
    </div>
  );
}
export function Logo() {
  return (
    <span className="brand">
      <span className="brand-mark">
        <i />
        <i />
        <i />
      </span>
      <strong>
        MIX<span> agent</span>
      </strong>
    </span>
  );
}

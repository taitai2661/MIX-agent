import { useQuery } from "@tanstack/react-query";
import { Check, ChevronRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { displayModelName } from "@/lib/format";
import { t, tf } from "@/lib/i18n";
import { useModels, useProjects } from "@/lib/queries";
import { SETTINGS_QUERY_OPTIONS } from "@/lib/settings";
import { useUi } from "@/lib/ui";

type Tone = "ok" | "warn" | "idle";

const DOT: Record<Tone, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  idle: "bg-line-strong",
};

/**
 * Agent-side readiness index on an empty thread.
 *
 * A blank agent workspace is the moment to answer "is this thing actually
 * set up to work on my repo?" before the first prompt. Each cell opens the
 * pane that owns the setting instead of dumping configuration into the
 * greeting.
 */
export function AgentReadiness() {
  const activeProjectId = useUi((s) => s.activeProjectId);
  const modelId = useUi((s) => s.modelId);
  const setView = useUi((s) => s.setView);
  const openSettings = useUi((s) => s.openSettings);

  const projects = useProjects();
  const models = useModels();
  const settings = useQuery(SETTINGS_QUERY_OPTIONS).data;
  const activeProject =
    projects.data?.find((project) => project.id === activeProjectId) ?? null;
  const modelList = models.data ?? [];
  const activeModelId = modelId || "auto";
  const review = settings?.review_edits === true;
  const sandbox = settings?.sandbox_terminal === true;
  const verify = settings?.verify_command?.trim() ?? "";

  const items: {
    id: string;
    label: string;
    value: string;
    detail: string;
    tone: Tone;
    onClick: () => void;
  }[] = [
    {
      id: "project",
      label: t("プロジェクト"),
      value: activeProject?.name ?? t("プロジェクト未選択"),
      detail: activeProject?.rootPath ?? t("作業するフォルダを選んでください"),
      tone: activeProject ? "ok" : "warn",
      onClick: () => setView("projects"),
    },
    {
      id: "model",
      label: t("モデル"),
      value:
        activeModelId === "auto"
          ? "Auto"
          : displayModelName(activeModelId, modelList),
      detail:
        modelList.length > 0
          ? tf("{count} 件のモデルが利用可能", { count: modelList.length })
          : t("モデル提供元が接続されていません"),
      tone: modelList.length > 0 ? "ok" : "warn",
      onClick: () => openSettings("models"),
    },
    {
      id: "verify",
      label: t("検証コマンド"),
      value: verify || t("未設定"),
      detail: verify
        ? t("変更後に自動で実行されます")
        : t("任意。設定すると完了前に検証します"),
      tone: verify ? "ok" : "idle",
      onClick: () => openSettings("general"),
    },
    {
      id: "safety",
      label: t("安全設定"),
      value: review ? t("編集は承認後") : t("編集は即時"),
      detail: sandbox
        ? t("シェルはサンドボックス内で実行")
        : t("シェルはサンドボックスなし"),
      tone: review || sandbox ? "ok" : "idle",
      onClick: () => openSettings("general"),
    },
  ];

  const ready = items.filter((item) => item.tone === "ok").length;

  return (
    <details
      aria-label={t("エージェントの準備")}
      className="w-full max-w-xl group/setup rounded-xl text-start open:bg-surface"
    >
      <summary className="mx-auto flex w-fit cursor-pointer items-center gap-2 rounded-lg px-3 py-1.5 hover:bg-hover">
        <ChevronRight
          className="group-open/setup:rotate-90"
          size={13}
          aria-hidden="true"
        />
        <span className="text-xs font-medium text-muted">
          {t("エージェントの準備")}
        </span>
        <span className="inline-flex items-center gap-1 font-mono text-2xs text-faint tabular-nums">
          {ready === items.length && (
            <Check size={11} aria-hidden="true" className="text-success" />
          )}
          {ready}/{items.length}
        </span>
      </summary>
      <div className="grid gap-px bg-line sm:grid-cols-2 lg:grid-cols-4">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            className="group flex min-w-0 flex-col gap-1 bg-surface p-3 text-start transition-colors duration-(--duration-feedback) hover:bg-hover"
          >
            <span className="flex items-center gap-1.5 text-2xs text-faint">
              <span
                aria-hidden="true"
                className={cn("size-1.5 shrink-0 rounded-full", DOT[item.tone])}
              />
              <span className="truncate">{item.label}</span>
              <ChevronRight
                size={11}
                aria-hidden="true"
                className="ms-auto shrink-0 text-faint opacity-0 transition-opacity duration-(--duration-feedback) group-hover:opacity-100"
              />
            </span>
            <span className="truncate text-xs font-medium text-fg">
              {item.value}
            </span>
            <span className="truncate text-2xs text-muted" title={item.detail}>
              {item.detail}
            </span>
          </button>
        ))}
      </div>
      <p className="m-0 border-t border-line px-4 py-2 text-2xs text-muted">
        {t(
          "実行中は、計画・サブエージェント・検証の進行状況が入力欄の上に表示されます。",
        )}
      </p>
    </details>
  );
}

import { ArrowUpRight, CircleAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { chord } from "@/lib/platform";
import {
  promptDetail,
  welcomeNote,
  greetingText,
  suggestionLabelId,
  type Suggestion,
  type Welcome,
} from "./greeting";
import { usePromptInsert } from "@/lib/promptInsert";
import { Button } from "@/components/ui/button";
import { useUi } from "@/lib/ui";
import { hintWithKeys } from "./MessageItem";
import { AgentReadiness } from "./AgentReadiness";

export function Welcome({
  welcome,
  hasModels,
  error,
  onReload,
}: {
  welcome: Welcome | null;
  hasModels: boolean;
  error?: unknown;
  onReload?: () => void;
}) {
  const setOnboardingForcedOpen = useUi((s) => s.setOnboardingForcedOpen);

  return (
    <div className="flex w-full animate-rise flex-col items-center gap-4 text-center">
      <div className="flex flex-col items-center gap-2">
        <p className="flex items-center gap-2.5 font-mono text-2xs text-faint">
          <span aria-hidden="true" className="size-2 rounded-full bg-brand" />
          MIX-agent
        </p>
        <h2 className="text-balance font-display text-display-sm leading-tight font-medium tracking-[-0.01em] text-fg sm:text-display">
          {t("何を手伝いましょうか？")}
        </h2>
        {welcome && (
          <p className="flex max-w-xl items-start gap-2 text-xs leading-5 text-muted">
            <ShieldCheck
              size={14}
              aria-hidden="true"
              className="mt-0.5 shrink-0 text-faint"
            />
            <span>{welcomeNote(welcome)}</span>
          </p>
        )}
      </div>
      {error != null ? (
        // A failed history fetch used to render as "no models configured",
        // hiding the failure behind setup advice. Show a recovery action.
        <div className="flex w-full max-w-xl flex-col items-start gap-3 rounded-xl border border-danger/30 bg-danger-soft p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-danger">
            <CircleAlert size={16} aria-hidden="true" />
            <span>
              {tf("{program} が失敗しました: {detail}", {
                program: t("読み込み"),
                detail: errorMessage(error) || t("エラー"),
              })}
            </span>
          </div>
          {onReload && (
            <Button variant="primary" size="sm" onClick={onReload}>
              {t("再試行")}
            </Button>
          )}
        </div>
      ) : !hasModels ? (
        <div className="flex w-full max-w-xl flex-col items-start gap-3 rounded-xl border border-warning/30 bg-warning-soft p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-warning">
            <CircleAlert size={16} aria-hidden="true" />
            <span>{t("モデル提供元が接続されていません")}</span>
          </div>
          <p className="text-xs leading-5 text-muted">
            {t(
              "スレッドを始めるには、Ollamaなどのローカルモデルを検出するか、APIキーを設定してください。",
            )}
          </p>
          <p className="text-xs text-muted">
            {t("接続前でも履歴や作業フォルダのファイルを閲覧できます。")}
          </p>
          <Button
            variant="primary"
            size="sm"
            onClick={() => setOnboardingForcedOpen(true)}
          >
            {t("初期設定ウィザードを開く")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function WelcomeActions({ welcome }: { welcome: Welcome | null }) {
  const surface = useUi((s) => s.surface);
  return (
    <div className="mx-auto flex w-full max-w-content flex-col items-center gap-2 px-4 pb-3 text-center">
      {welcome && <WelcomeSuggestions suggestions={welcome.suggestions} />}
      {surface === "desktop-agent" && <AgentReadiness />}
      <p className="text-xs leading-5 text-faint">
        {hintWithKeys(
          tf("何でも質問してください。/ でコマンド、{shortcut} で検索。", {
            shortcut: chord("Mod", "K"),
          }),
          ["/", chord("Mod", "K")],
        )}
      </p>
    </div>
  );
}

/** Context-driven starters as an index list: each row fills the composer,
 *  like the quick prompts it replaces, so nothing is sent without an explicit
 *  keystroke. */
function WelcomeSuggestions({
  suggestions,
}: {
  suggestions: readonly Suggestion[];
}) {
  const insertPrompt = usePromptInsert((s) => s.insertPrompt);
  return (
    <div className="flex w-full flex-wrap justify-center gap-2">
      {suggestions.map((suggestion) => (
        <button
          key={suggestion.id}
          type="button"
          onClick={() => {
            const detail = promptDetail(suggestion);
            insertPrompt(detail.text, detail.mode);
          }}
          className={cn(
            "group flex max-w-full items-center gap-2 rounded-full border border-line bg-surface px-3 py-1.5 text-start",
            "transition-colors duration-(--duration-feedback) ease-(--ease) hover:bg-hover active:bg-active",
          )}
        >
          <span className="min-w-0 flex-1 text-xs leading-5 text-fg">
            {greetingText(suggestionLabelId(suggestion.id), suggestion.label)}
          </span>
          <ArrowUpRight
            size={14}
            aria-hidden="true"
            className="shrink-0 text-faint transition-[color,transform] duration-(--duration-feedback) ease-(--ease) group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-fg"
          />
        </button>
      ))}
    </div>
  );
}

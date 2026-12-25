import {
  ArrowUp,
  AtSign,
  Camera,
  Check,
  Mic,
  Paperclip,
  Plus,
  Square,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { chord } from "@/lib/platform";
import type { SendShortcut } from "@/lib/ui";
import type { ModelView, ProviderView } from "@/lib/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  DropdownMenuTriggerButton,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { ALL_MODES } from "./composerModes";
import type { ComposerMode } from "./composerTypes";
import { LocalRuntimeStatusChip } from "./LocalRuntimeStatusChip";
import { ModelPicker } from "./ModelPicker";

import { MAX_ATTACHMENTS } from "./useAttachments";

interface ComposerToolbarProps {
  mode: ComposerMode;
  setMode: (mode: ComposerMode) => void;
  /** Modes the active surface exposes. When empty, fall back to ALL_MODES. */
  allowedModes?: ReadonlyArray<ComposerMode>;
  models: ModelView[];
  modelId: string;
  setModelId: (id: string) => void;
  providers: ProviderView[];
  modelsPending: boolean;

  attachmentCount: number;
  attaching: boolean;
  onAttach: () => void | Promise<void>;
  onScreenshot?: () => void | Promise<void>;
  /** False when `getDisplayMedia` is unavailable: the button hides its
   *  affordance instead of failing on click (Tauri WebView without screen
   *  capture support). */
  screenshotAvailable?: boolean;
  /** Inserts `@` at the caret and opens the mention popover. */
  onInsertMention: () => void;
  temporaryMode: boolean;
  onTemporaryModeChange: (value: boolean) => void;
  allowTools: boolean;
  onAllowToolsChange: (value: boolean) => void;
  listening: boolean;
  toggleVoiceInput: () => void;
  speechSupported: boolean;
  busy: boolean;
  canSteer: boolean;
  canSend: boolean;
  sendDisabledReason: string | null;
  sendShortcut: SendShortcut;
  onSubmit: () => void | Promise<void>;
  onStop: () => void;
}

const TOOL_BUTTON = "shrink-0 text-muted hover:text-fg";

export function ComposerToolbar({
  mode,
  setMode,
  allowedModes,
  models,
  modelId,
  setModelId,
  providers,
  modelsPending,

  attachmentCount,
  attaching,
  onAttach,
  onScreenshot,
  screenshotAvailable = false,
  onInsertMention,
  temporaryMode,
  onTemporaryModeChange,
  allowTools,
  onAllowToolsChange,
  listening,
  toggleVoiceInput,
  speechSupported,
  busy,
  canSteer,
  canSend,
  sendDisabledReason,
  sendShortcut,
  onSubmit,
  onStop,
}: ComposerToolbarProps) {
  // Narrow the master mode list down to what the active surface allows. When
  // the surface only allows one mode we show a static tag instead of a menu.
  const MODES =
    allowedModes && allowedModes.length > 0
      ? ALL_MODES.filter((m) => allowedModes.includes(m.id))
      : ALL_MODES;
  const activeMode = MODES.find((m) => m.id === mode) ?? MODES[0];
  const full = attaching || attachmentCount >= MAX_ATTACHMENTS;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1 px-2 pt-1 pb-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("添付と参照")}
            title={t("添付と参照")}
            className={cn(TOOL_BUTTON, "rounded-full bg-hover")}
          >
            {attaching ? <Spinner size={12} /> : <Plus size={16} />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="top"
          onCloseAutoFocus={(event) => {
            if (document.activeElement instanceof HTMLTextAreaElement)
              event.preventDefault();
          }}
        >
          <DropdownMenuItem
            disabled={full}
            onSelect={() => void onAttach()}
            description={t("貼り付け・ドロップにも対応")}
          >
            <Paperclip size={16} />
            {t("画像を添付")}
          </DropdownMenuItem>
          {onScreenshot && (
            <DropdownMenuItem
              disabled={!screenshotAvailable || full}
              onSelect={() => void onScreenshot()}
              description={
                screenshotAvailable
                  ? t("共有する画面を選択")
                  : t("この環境では画面キャプチャに対応していません")
              }
            >
              <Camera size={16} />
              {t("スクショを撮って添付")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            description={t(
              "@ でファイル・スキル・エージェント・メモリを参照できます",
            )}
            onSelect={onInsertMention}
          >
            <AtSign size={16} />
            {t("ファイル・スキルを参照")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Run mode — the single mode control. */}
      {MODES.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <DropdownMenuTriggerButton
              aria-label={t("モード")}
              title={t(activeMode.label)}
              className="h-8 max-w-32 shrink-0 border-transparent bg-transparent px-2 text-muted hover:bg-hover hover:text-fg sm:max-w-48"
            >
              <activeMode.Icon
                size={13}
                className="shrink-0"
                aria-hidden="true"
              />
              {/* Always visible with truncation: hiding the label at narrow
                  widths used to reflow the whole toolbar mid-resize. */}
              <span className="min-w-0 truncate">{t(activeMode.label)}</span>
            </DropdownMenuTriggerButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>{t("モード")}</DropdownMenuLabel>
            {MODES.map((m) => (
              <DropdownMenuItem
                key={m.id}
                onSelect={() => setMode(m.id)}
                description={t(m.hint)}
              >
                <m.Icon
                  size={13}
                  className="shrink-0 text-muted"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {t(m.label)}
                </span>
                {m.id === mode && (
                  <Check
                    size={13}
                    className="ms-auto shrink-0 text-brand"
                    aria-hidden="true"
                  />
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        // Single-mode surface (e.g. desktop-agent → "agent"): render a static
        // tag so the toolbar still announces what mode is active.
        <span
          title={t(activeMode.label)}
          className="inline-flex h-8 min-w-0 shrink items-center gap-1.5 px-2 text-xs font-medium text-fg"
        >
          <activeMode.Icon
            size={13}
            className="shrink-0 text-muted"
            aria-hidden="true"
          />
          <span className="min-w-0 truncate">{t(activeMode.label)}</span>
        </span>
      )}

      <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1 gap-y-1">
        <ModelPicker
          models={models}
          value={modelId}
          onChange={setModelId}
          providers={providers}
          pending={modelsPending}
          temporary={temporaryMode}
          onTemporaryChange={onTemporaryModeChange}
          allowTools={allowTools}
          onAllowToolsChange={onAllowToolsChange}
          runtimeStatus={
            <LocalRuntimeStatusChip
              modelId={modelId}
              models={models}
              providers={providers}
            />
          }
          className="h-8 min-w-24 max-w-40 shrink border-transparent bg-transparent px-1.5 text-muted hover:bg-hover hover:text-fg sm:max-w-44 sm:px-2"
        />

        <span
          aria-hidden="true"
          className="mx-0.5 hidden h-5 w-px shrink-0 bg-line min-[480px]:block"
        />

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={toggleVoiceInput}
          disabled={!speechSupported}
          title={
            speechSupported
              ? t("音声入力")
              : `${t("音声入力")} — ${t("このブラウザは音声入力に対応していません")}`
          }
          aria-label={t("音声入力")}
          aria-disabled={!speechSupported}
          className={cn(
            "shrink-0",
            listening ? "relative text-fg" : TOOL_BUTTON,
          )}
        >
          <Mic size={16} />
          {listening && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-md border border-current opacity-60 animate-mix-pulse motion-reduce:animate-none"
            />
          )}
        </Button>

        {/* Stop and send share one `size="icon"` slot, so both glyphs are the
            same 16px and swapping between them does not shift the row. */}
        {busy ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {canSteer && (
              <Button
                variant="primary"
                size="icon"
                onClick={() => void onSubmit()}
                aria-label={t("実行中に追加指示を送る")}
                title={t("実行中に追加指示を送る")}
                className="shrink-0 rounded-full bg-brand text-on-solid hover:bg-brand-hover"
              >
                <ArrowUp size={16} />
              </Button>
            )}
            <Button
              variant="default"
              size="icon"
              onClick={onStop}
              aria-label={t("停止")}
              title={t("停止")}
              className="shrink-0 rounded-full shadow-xs"
            >
              <Square size={16} />
            </Button>
          </div>
        ) : (
          <Button
            variant="primary"
            size="icon"
            disabled={!canSend}
            onClick={() => void onSubmit()}
            aria-label={
              sendDisabledReason
                ? `${t("送信")} — ${sendDisabledReason}`
                : t("送信")
            }
            aria-keyshortcuts={
              sendShortcut === "modifier"
                ? "meta+Enter ctrl+Enter"
                : "Enter meta+Enter ctrl+Enter"
            }
            title={
              sendDisabledReason ??
              `${t("送信")} (${sendShortcut === "modifier" ? chord("Mod", "Enter") : "Enter"})`
            }
            className="shrink-0 rounded-full bg-brand text-on-solid hover:bg-brand-hover active:scale-95 disabled:bg-active disabled:text-faint"
          >
            <ArrowUp size={16} />
          </Button>
        )}
      </div>
    </div>
  );
}

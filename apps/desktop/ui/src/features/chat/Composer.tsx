import { DraftReview } from "./DraftReview";
import { ProjectContextBar } from "./ProjectContextBar";
import { memo, useMemo } from "react";
import { Eye, EyeOff, Wrench } from "lucide-react";
import { cn } from "@/lib/cn";
import { t, useLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ErrorBox } from "@/components/shared";
import {
  ComposerAttachments,
  ComposerDropOverlay,
} from "./ComposerAttachments";
import { ProjectMenu } from "./ProjectMenu";
import { ComposerToolbar } from "./ComposerToolbar";
import { ContextMeter } from "./ContextMeter";
import { MentionPopover } from "./MentionPopover";
import { SlashCommandPopover } from "./SlashCommandPopover";
import {
  SHARED_EMPTY_MODELS,
  SHARED_EMPTY_PROJECTS,
  SHARED_EMPTY_PROVIDERS,
  useChatComposerContext,
} from "./ChatComposerContext";
import type { ComposerMode, ComposerProps } from "./composerTypes";
import { collectPasteImages } from "./collectPasteImages";
import { useComposerState } from "./useComposerState";

export type { DraftAttachment } from "./composerTypes";

/** Stable no-op for the provider-less fallback path (tests pass real ones). */
const NOOP_SET_MODE: (mode: ComposerMode) => void = () => {};
const NOOP_SET_MODEL: (id: string) => void = () => {};

export const Composer = memo(function Composer(props: ComposerProps) {
  // `memo` would otherwise keep the previous locale's copy when settings
  // change the display language with unchanged props.
  useLanguage();
  // UI state comes from the provider when the caller omits it. `useUi`
  // selectors inside the provider keep this subscribed per-field, so run
  // streaming (~16 store flushes/s) does not re-render the composer.
  const ctx = useChatComposerContext();
  const storeSendShortcut = useUi((s) => s.sendShortcut);
  const sendShortcut = props.sendShortcut ?? storeSendShortcut;
  const mode = props.mode ?? ctx?.mode ?? "chat";
  const setMode = props.setMode ?? ctx?.setMode ?? NOOP_SET_MODE;
  const allowedModes = props.allowedModes ?? ctx?.allowedModes;
  const models = props.models ?? ctx?.models ?? SHARED_EMPTY_MODELS;
  const modelId = props.modelId ?? ctx?.modelId ?? "auto";
  const setModelId = props.setModelId ?? ctx?.setModelId ?? NOOP_SET_MODEL;
  const providers = props.providers ?? ctx?.providers ?? SHARED_EMPTY_PROVIDERS;
  const projects = props.projects ?? ctx?.projects ?? SHARED_EMPTY_PROJECTS;
  const projectId = props.projectId ?? ctx?.projectId ?? null;
  const onProjectChange = props.onProjectChange ?? ctx?.onProjectChange;
  const onCreateProject = props.onCreateProject ?? ctx?.onCreateProject;
  const modelsPending = props.modelsPending ?? ctx?.modelsPending ?? false;
  const projectsPending =
    props.projectsPending ?? ctx?.projectsPending ?? false;
  const modelsError = props.modelsError ?? ctx?.modelsError ?? null;
  const providersError = props.providersError ?? ctx?.providersError ?? null;
  const projectsError = props.projectsError ?? ctx?.projectsError ?? null;
  const dataError = modelsError ?? providersError ?? projectsError;
  const onDataRetry = props.onDataRetry ?? ctx?.onDataRetry;
  const {
    busy,
    onSend,
    onStop,
    onSteer,
    draftKey = null,
    contextUsage = null,
    modelContextWindow = 0,
  } = props;

  const activeProject = projects.find((p) => p.id === projectId);
  const rootPath = activeProject?.rootPath ?? null;

  const selectedModel =
    modelId === "auto" ? undefined : models.find((m) => m.id === modelId);
  const isAutoModel = modelId === "auto";
  // The selected model is gone from the list — its provider was deleted, or the
  // models failed to load while an id was already set. Sending would queue a run
  // against a model id no provider can serve, and the failure only surfaces
  // after the run starts, so it is blocked here instead. The `models.length > 0`
  // guard keeps an empty list from reading as "stale" on first load, which would
  // hide the real state (nothing is configured yet). `auto` is a pseudo-model
  // resolved server-side and is never stale.
  const staleModel =
    !!modelId && !isAutoModel && models.length > 0 && !selectedModel;

  const state = useComposerState({
    setMode,
    allowedModes,
    draftKey,
    rootPath,
    sendShortcut,
    busy,
    modelId,
    setModelId,
    selectedModel,
    staleModel,
    onSend,
    onSteer,
  });

  const canSteer = busy && !!onSteer && state.draft.trim().length > 0;

  // Match Rust's MAX_CONTENT_CHARS and chars().count() for astral symbols.
  const count = useMemo(
    () =>
      state.draft.length < 180_000
        ? state.draft.length
        : Array.from(state.draft).length,
    [state.draft],
  );
  const placeholder =
    mode === "plan"
      ? t("計画したい内容を入力…（読み取り専用）")
      : mode === "agent"
        ? t("エージェントへの指示を入力… (ターミナル実行・ファイル編集が可能)")
        : mode === "thinking"
          ? t("深く考えてほしいことを入力…")
          : t("MIX-agent に話しかける…");

  return (
    <div className="shrink-0 bg-bg px-4 pb-4 pt-2 sm:px-6">
      <div className="relative mx-auto flex w-full max-w-content flex-col gap-1.5">
        {rootPath && projectId && (
          <ProjectContextBar
            key={projectId}
            projectId={projectId}
            root={rootPath}
            draft={state.draft}
            insert={(text) => {
              state.onDraftChange(
                state.draft ? state.draft + "\n" + text : text,
              );
              state.textareaRef.current?.focus();
            }}
          />
        )}
        {state.slashQuery !== null && state.mentionQuery === null && (
          <SlashCommandPopover
            query={state.slashQuery}
            onSelect={state.onSelectSlashCommand}
            selectedIndex={state.slashIndex}
            setSelectedIndex={state.setSlashIndex}
            allowedModes={allowedModes}
          />
        )}
        <div
          onDragOver={(e) => {
            if ([...(e.dataTransfer?.types ?? [])].includes("Files")) {
              e.preventDefault();
              state.setIsDragging(true);
            }
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node)) return;
            state.setIsDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            state.setIsDragging(false);
            const files = [...(e.dataTransfer?.files ?? [])];
            if (files.length > 0) {
              void state.handleDropFiles(files);
            }
          }}
          className={cn(
            "relative flex flex-col overflow-hidden rounded-3xl border border-line-strong bg-surface shadow-xs",
            "transition-[border-color,box-shadow] duration-(--duration-panel) ease-(--ease)",
            // The border carries focus, not a four-pixel ring around the card:
            // the accent stays on the send control and selection.
            "focus-within:border-brand/70 focus-within:shadow-sm",
            state.isDragging &&
              "border-brand bg-brand-soft/20 ring-2 ring-brand/20",
          )}
        >
          {state.isDragging && <ComposerDropOverlay />}
          <DraftReview
            key={draftKey}
            state={state}
            root={rootPath}
            provider={providers.find(
              (p) => p.id === selectedModel?.provider_id,
            )}
            model={selectedModel?.label ?? modelId}
          />
          <ComposerAttachments
            attachments={state.attachments}
            visionWarning={state.visionWarning}
            onRemove={state.removeAttachment}
          />

          <div className="relative">
            {state.mentionQuery !== null && (
              <MentionPopover
                rootPath={rootPath}
                query={state.mentionQuery}
                onSelect={state.onSelectMention}
                selectedIndex={state.mentionIndex}
                setSelectedIndex={state.setMentionIndex}
              />
            )}
            <textarea
              ref={state.textareaRef}
              data-composer-input
              rows={1}
              aria-label={t("メッセージを入力")}
              aria-describedby="composer-hints"
              placeholder={placeholder}
              value={state.draft}
              onChange={(e) => state.onDraftChange(e.target.value)}
              onCompositionStart={state.onCompositionStart}
              onCompositionEnd={state.onCompositionEnd}
              onKeyUp={(e) => {
                if (
                  !["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(
                    e.key,
                  )
                ) {
                  state.checkMention();
                  state.checkSlash();
                }
              }}
              onClick={() => {
                state.checkMention();
                state.checkSlash();
              }}
              onPaste={(e) => {
                // Decide synchronously: `preventDefault()` after an await is
                // already too late — the browser has inserted the clipboard's
                // text/plain representation into the textarea by then.
                const images = collectPasteImages(e);
                if (images.length === 0) return;
                e.preventDefault();
                void state.addImageFiles(images).catch(() => undefined);
              }}
              onDrop={(e) => {
                e.preventDefault();
                state.setIsDragging(false);
                const files = [...(e.dataTransfer?.files ?? [])];
                if (files.length > 0) {
                  void state.handleDropFiles(files);
                }
              }}
              onDragOver={(e) => {
                if ([...(e.dataTransfer?.types ?? [])].includes("Files")) {
                  e.preventDefault();
                  state.setIsDragging(true);
                }
              }}
              onKeyDown={state.onKeyDown}
              className="motion-safe:transition-[height] duration-(--duration-feedback) max-h-64 min-h-16 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-base leading-7 text-fg placeholder:text-faint outline-none"
            />
          </div>

          <ComposerToolbar
            mode={mode}
            setMode={setMode}
            allowedModes={allowedModes}
            models={models}
            modelId={modelId}
            setModelId={setModelId}
            providers={providers}
            modelsPending={modelsPending}
            attachmentCount={state.attachments.length}
            attaching={state.attaching}
            onAttach={state.onAttach}
            onScreenshot={state.captureScreenshot}
            screenshotAvailable={state.screenshotAvailable}
            onInsertMention={state.onInsertMention}
            temporaryMode={state.temporaryMode}
            onTemporaryModeChange={state.setTemporaryMode}
            allowTools={state.allowTools}
            onAllowToolsChange={state.setAllowTools}
            listening={state.listening}
            toggleVoiceInput={state.toggleVoiceInput}
            speechSupported={state.speechSupported}
            busy={busy}
            canSteer={canSteer}
            canSend={state.canSend}
            sendDisabledReason={state.sendDisabledReason}
            sendShortcut={sendShortcut}
            onSubmit={state.onSubmit}
            onStop={onStop}
          />
        </div>

        <div
          id="composer-hints"
          className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 px-2 text-xs text-faint"
        >
          {(!allowedModes?.length || allowedModes.includes("agent")) && (
            <ProjectMenu
              projects={projects}
              projectId={projectId}
              onProjectChange={onProjectChange}
              onCreateProject={onCreateProject}
              pending={projectsPending}
            />
          )}
          {state.autoVisionActive && state.hasImage && (
            <Badge tone="info">
              <Eye size={10} aria-hidden="true" />
              {t("Auto (Vision) に自動切替")}
            </Badge>
          )}
          {state.temporaryMode && (
            <Badge tone="warning">
              <EyeOff size={10} aria-hidden="true" />
              {t("一時モード: この送信は保存されません")}
            </Badge>
          )}
          {!modelId && models.length > 0 && (
            <Badge tone="warning">
              <Wrench size={10} aria-hidden="true" />
              {t("モデル未設定")}
            </Badge>
          )}
          {staleModel && (
            <Badge tone="danger">
              <Wrench size={10} aria-hidden="true" />
              {t("選択したモデルが利用できません")}
            </Badge>
          )}
          <span className="min-w-0 flex-1" />
          <ContextMeter usage={contextUsage} modelWindow={modelContextWindow} />
          {/* Always in the tree with a reserved width: mounting the counter on
              the first keystroke used to shift the whole hint row. */}
          <span
            className={cn(
              "min-w-12 text-end font-mono text-2xs tabular-nums",
              count > 200_000 && "text-danger",
              count < 180_000 && "invisible",
            )}
            aria-live="off"
            aria-hidden={count < 180_000}
          >
            {count.toLocaleString()} {t("文字")}
          </span>
        </div>

        {staleModel && (
          <ErrorBox
            error={t(
              "選択したモデルのプロバイダーが削除されています。モデルを再選択してください。",
            )}
          />
        )}

        {dataError != null && (
          <ErrorBox
            error={dataError}
            action={onDataRetry ? t("再試行") : undefined}
            onAction={onDataRetry}
          />
        )}
        {state.voiceError && (
          <Alert tone="danger" role="status">
            {state.voiceError}
          </Alert>
        )}
        {state.visionWarning && (
          <Alert tone="warning">
            {t("画像を添付するにはVision対応モデルを選択してください")}
          </Alert>
        )}
        {state.attachError && <ErrorBox error={state.attachError} />}
      </div>
    </div>
  );
});

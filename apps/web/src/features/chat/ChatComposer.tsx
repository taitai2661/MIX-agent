import { api, type Row } from "@/app/api";
import { t } from "@/app/i18n";
import { modKey } from "@/app/platform";
import { Button } from "@/components/button";
import { ModelPicker } from "@/components/model-picker";
import { SelectMenu } from "@/components/select-menu";
import { ErrorBox } from "@/components/shared";
import { Toggle } from "@/components/toggle";
import {
  ArrowUp,
  Bot,
  Brain,
  Check,
  FileText,
  FolderKanban,
  ListChecks,
  MessageSquare,
  Paperclip,
  Pencil,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Trash2,
  UserCog,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";

import { safeStorage } from "@/lib/storage";

import { ModeStatus } from "./ModeStatus";
import type {
  Artifact,
  ChatAgent,
  ChatMode,
  ChatModel,
  PermissionRule,
  Run,
  Tool,
} from "./types";

const modes = [
  "chat",
  "thinking",
  "agent",
] as const satisfies readonly ChatMode[];

/** Same values and localStorage key as the Desktop `sendShortcut` setting. */
export type SendShortcut = "enter" | "modifier";
const SEND_SHORTCUT_KEY = "mix-agent-send-shortcut";

function readSendShortcut(): SendShortcut {
  const stored = safeStorage.get(SEND_SHORTCUT_KEY);
  return stored === "modifier" || stored === "enter" ? stored : "enter";
}

/** A queued mid-run instruction, as returned by `/runs/{id}/steering`. */
export type SteeringItem = { seq: number; content: string };

export type ChatComposerProps = {
  text: string;
  onTextChange: (value: string) => void;
  onSubmit: (event?: FormEvent<HTMLFormElement>) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  attachments: Artifact[];
  onRemoveAttachment: (artifact: Artifact) => void;
  onAttach: (files: File[]) => void;
  uploading: boolean;
  models?: ChatModel[];
  agents?: ChatAgent[];
  projects?: Row[];
  tools?: Tool[];
  permissionRules?: PermissionRule[];
  model: string;
  onModelChange: (id: string) => void;
  mode: ChatMode;
  onModeChange: (mode: ChatMode) => void;
  reasoningEffort?: string;
  onReasoningEffortChange?: (value: string) => void;
  researchMode: boolean;
  onResearchModeChange: (value: boolean) => void;
  agent: string;
  onAgentChange: (id: string) => void;
  selectedProject: string;
  onSelectedProjectChange: (id: string) => void;
  conversationId?: string;
  temporaryMode: boolean;
  onTemporaryModeChange: (value: boolean) => void;
  allowTools: boolean;
  onAllowToolsChange: (value: boolean) => void;
  active: boolean;
  busy: boolean;
  needsProviderSetup: boolean;
  hasNoProviders: boolean;
  pageError: unknown;
  onRetry: () => void;
  retryLabel?: string;
  onConnectProvider: () => void;
  onStop: () => void;
  run?: Run;
  /** Overrides the stored "Modifier send" preference (used in tests/hosts). */
  sendShortcut?: SendShortcut;
  /** Overrides the built-in REST steering writer (used in tests/hosts). */
  onSteer?: (content: string) => void | Promise<void>;
};

/** The composer form plus its footer; send/stop and model settings live here. */
export function ChatComposer({
  text,
  onTextChange,
  onSubmit,
  textareaRef,
  attachments,
  onRemoveAttachment,
  onAttach,
  uploading,
  models,
  agents,
  projects,
  tools,
  permissionRules,
  model,
  onModelChange,
  mode,
  onModeChange,
  researchMode,
  onResearchModeChange,
  agent,
  onAgentChange,
  selectedProject,
  onSelectedProjectChange,
  conversationId,
  temporaryMode,
  onTemporaryModeChange,
  allowTools,
  onAllowToolsChange,
  active,
  busy,
  needsProviderSetup,
  hasNoProviders,
  pageError,
  onRetry,
  retryLabel,
  onConnectProvider,
  onStop,
  run,
  sendShortcut: sendShortcutProp,
  onSteer,
  reasoningEffort = "",
  onReasoningEffortChange,
}: ChatComposerProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [storedShortcut, setStoredShortcut] =
    useState<SendShortcut>(readSendShortcut);
  const sendShortcut = sendShortcutProp ?? storedShortcut;

  // A Run being streamed accepts fresh instructions through the steering queue.
  // The queue lives on the server (run.data), so poll it twice a second like
  // Desktop does; editing/removing happens before the next turn consumes it.
  const runId = run?.id;
  const steeringEnabled = active && !!runId;
  const [steeringItems, setSteeringItems] = useState<SteeringItem[]>([]);
  const [steeringError, setSteeringError] = useState<unknown>(null);
  const [editingSeq, setEditingSeq] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [steeringBusy, setSteeringBusy] = useState(false);
  const steerEditRef = useRef<HTMLInputElement>(null);

  const refreshSteering = useCallback(async () => {
    if (!runId) {
      setSteeringItems([]);
      return;
    }
    try {
      const items = await api<SteeringItem[]>(
        `/runs/${encodeURIComponent(runId)}/steering`,
      );
      setSteeringItems(Array.isArray(items) ? items : []);
      setSteeringError(null);
    } catch (error) {
      // A finished Run or a transient network error just means "nothing shown".
      setSteeringError(error);
    }
  }, [runId]);

  useEffect(() => {
    const sync = () => setStoredShortcut(readSendShortcut());
    if (typeof window !== "undefined") {
      window.addEventListener("storage", sync);
      window.addEventListener("mix-agent-send-shortcut", sync);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", sync);
        window.removeEventListener("mix-agent-send-shortcut", sync);
      }
    };
  }, []);

  useEffect(() => {
    if (!steeringEnabled) {
      setSteeringItems([]);
      setSteeringError(null);
      setEditingSeq(null);
      return;
    }
    void refreshSteering();
    const timer = window.setInterval(() => void refreshSteering(), 2_000);
    return () => window.clearInterval(timer);
  }, [steeringEnabled, refreshSteering]);

  useEffect(() => {
    if (editingSeq === null) return;
    steerEditRef.current?.focus();
    steerEditRef.current?.select();
  }, [editingSeq]);

  // A Run that finishes can consume the item being edited.
  useEffect(() => {
    if (!active) setEditingSeq(null);
  }, [active]);

  const steer = async () => {
    const content = text.trim();
    if (!content || steeringBusy) return;
    if (!runId && !onSteer) return;
    setSteeringBusy(true);
    try {
      if (onSteer) await onSteer(content);
      else
        await api(`/runs/${encodeURIComponent(runId!)}/steer`, "POST", {
          content,
        });
      onTextChange("");
      await refreshSteering();
    } catch (error) {
      setSteeringError(error);
    } finally {
      setSteeringBusy(false);
    }
  };

  const saveSteering = async (seq: number, content: string) => {
    if (!runId || !content.trim() || steeringBusy) return;
    setSteeringBusy(true);
    try {
      await api(
        `/runs/${encodeURIComponent(runId)}/steering/${seq}/update`,
        "POST",
        { content },
      );
      setEditingSeq(null);
      await refreshSteering();
    } catch (error) {
      setSteeringError(error);
    } finally {
      setSteeringBusy(false);
    }
  };

  const removeSteering = async (seq: number) => {
    if (!runId || steeringBusy) return;
    setSteeringBusy(true);
    try {
      await api(
        `/runs/${encodeURIComponent(runId)}/steering/${seq}/remove`,
        "POST",
      );
      await refreshSteering();
    } catch (error) {
      setSteeringError(error);
    } finally {
      setSteeringBusy(false);
    }
  };

  const selected = models?.find((x) => x.id === model);
  const selectedAgent = agents?.find((a) => a.id === agent);
  const modeLabels: Record<ChatMode, string> = {
    chat: t("チャット"),
    thinking: t("思考"),
    agent: t("エージェント"),
  };
  const modeLabel = modeLabels[mode];
  const modelLabel =
    model === "auto"
      ? "Auto"
      : selected?.data.name || selected?.data.model_id || t("モデルを選択");
  const permissionCounts = (tools || []).reduce(
    (counts: Record<string, number>, tool) => {
      const rule = permissionRules
        ?.filter((r) => r.data.agent_id === agent && r.data.tool_id === tool.id)
        .at(-1);
      const value = rule?.data.permission || tool.default_permission || "allow";
      counts[value] = (counts[value] || 0) + 1;
      return counts;
    },
    {},
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = el.scrollHeight + "px";
    }
  }, [text, textareaRef]);

  return (
    <div className="composer-wrap">
      {needsProviderSetup && (
        <div className="notice chat-setup-cta" role="status">
          <Bot size={17} />
          <span>
            {t(
              hasNoProviders
                ? "AI Providerが接続されていません。チャットを始めるにはProviderを接続してください。"
                : "利用できるモデルがありません。Providerを接続してモデルを取得してください。",
            )}
          </span>
          <Button variant="outline" onClick={onConnectProvider}>
            {t("Providerを接続")}
          </Button>
        </div>
      )}
      <ErrorBox error={pageError} onRetry={onRetry} retryLabel={retryLabel} />
      {steeringEnabled && steeringItems.length > 0 && (
        <div className="steering-queue">
          <div className="steering-heading">
            <ListChecks size={12} aria-hidden="true" />
            <span>
              {t("{count}件の指示を次のターンで送信します", {
                count: steeringItems.length,
              })}
            </span>
          </div>
          {steeringError !== null && (
            <div className="send-hint" role="alert">
              {t("操作できませんでした")}
            </div>
          )}
          <ul className="steering-items">
            {steeringItems.map((item) => (
              <li key={item.seq} className="steering-item">
                {editingSeq === item.seq ? (
                  <>
                    <input
                      ref={steerEditRef}
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingSeq(null);
                        } else if (e.key === "Enter") {
                          e.preventDefault();
                          if (editDraft.trim() && !steeringBusy)
                            void saveSteering(item.seq, editDraft);
                        }
                      }}
                      aria-label={t("指示を編集")}
                    />
                    <button
                      type="button"
                      aria-label={t("保存")}
                      title={t("保存")}
                      disabled={!editDraft.trim() || steeringBusy}
                      onClick={() => void saveSteering(item.seq, editDraft)}
                    >
                      <Check size={12} />
                    </button>
                  </>
                ) : (
                  <>
                    <span>{item.content}</span>
                    <button
                      type="button"
                      aria-label={t("指示を編集")}
                      title={t("指示を編集")}
                      onClick={() => {
                        setEditDraft(item.content);
                        setEditingSeq(item.seq);
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                    <button
                      type="button"
                      aria-label={t("指示を削除")}
                      title={t("指示を削除")}
                      disabled={steeringBusy}
                      onClick={() => void removeSteering(item.seq)}
                    >
                      <Trash2 size={11} />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <form className="composer" onSubmit={onSubmit}>
        {temporaryMode && (
          <p className="temporary-notice" role="status">
            {t(
              "一時モード: Run終了後にMIX側の会話・回答・送信した添付を削除します。選択した添付は送信前にアップロードされます。Toolは",
            )}
            {t(
              allowTools
                ? "許可中（外部への送信や副作用が残る場合があります）"
                : "無効",
            )}
            。
          </p>
        )}
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((a) => (
              <span
                key={a.artifact_id}
                className={
                  a.mime?.startsWith("image/") ? "attachment-image-span" : ""
                }
              >
                {a.mime?.startsWith("image/") ? (
                  <img
                    src={`/api/v1/artifacts/${encodeURIComponent(a.artifact_id)}`}
                    alt=""
                    className="attachment-thumb"
                  />
                ) : (
                  <FileText size={13} />
                )}
                <span className="attachment-name">{a.name}</span>
                <button
                  type="button"
                  aria-label={t("添付解除")}
                  onClick={() => onRemoveAttachment(a)}
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={textareaRef}
          aria-label={t("メッセージ")}
          placeholder={t("MIX agent にメッセージを送信…")}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          onPaste={(e) => {
            const items = Array.from(e.clipboardData.items);
            const files = items
              .filter((item) => item.kind === "file")
              .map((item) => item.getAsFile())
              .filter((f): f is File => f !== null);
            if (files.length > 0) {
              e.preventDefault();
              onAttach(files);
            }
          }}
          onKeyDown={(e) => {
            if (
              e.key !== "Enter" ||
              e.nativeEvent.isComposing ||
              e.nativeEvent.keyCode === 229
            )
              return;
            // Mirrors Desktop's useComposerState: in "modifier" mode plain
            // Enter inserts a newline; in "enter" mode Cmd/Ctrl+Enter also
            // sends. IME composition is never treated as a send.
            const modifier = e.metaKey || e.ctrlKey;
            const send =
              sendShortcut === "modifier" ? modifier : modifier || !e.shiftKey;
            if (send) {
              e.preventDefault();
              onSubmit();
            }
          }}
        />
        <div className="composer-bottom">
          <details className="assistant-settings">
            <summary>
              <SlidersHorizontal size={15} />
              <span className="assistant-settings-summary">
                {modelLabel} · {modeLabel}
              </span>
            </summary>
            <div className="assistant-settings-panel">
              <div className="assistant-panel-head">
                <span className="assistant-panel-icon">
                  <SlidersHorizontal size={15} />
                </span>
                <span className="assistant-panel-title">
                  <b>{t("アシスタント設定")}</b>
                  <small>
                    {modelLabel} · {modeLabel}
                  </small>
                </span>
              </div>
              <div className="assistant-sections">
                <section className="assistant-section">
                  <h4 className="assistant-section-title">
                    {t("モデルと応答方法")}
                  </h4>
                  <div className="assistant-setting-row">
                    <span>{t("モデル")}</span>
                    <ModelPicker
                      models={models}
                      value={model}
                      onChange={onModelChange}
                      temporaryMode={temporaryMode}
                      allowTools={allowTools}
                      onTemporaryModeChange={onTemporaryModeChange}
                      onAllowToolsChange={onAllowToolsChange}
                    />
                  </div>
                  <div className="assistant-setting-row mode-row">
                    <span>{t("応答方法")}</span>
                    <div className="mode-switch">
                      {modes.map((m) => (
                        <button
                          type="button"
                          key={m}
                          disabled={active}
                          className={mode === m ? "selected" : ""}
                          aria-pressed={mode === m}
                          onClick={() => onModeChange(m)}
                        >
                          {m === "chat" ? (
                            <MessageSquare size={13} />
                          ) : m === "thinking" ? (
                            <Brain size={13} />
                          ) : (
                            <Bot size={13} />
                          )}
                          {modeLabels[m]}
                        </button>
                      ))}
                    </div>
                  </div>
                  {mode === "thinking" && (
                    <div className="assistant-setting-row">
                      <span>{t("思考の深さ")}</span>
                      <SelectMenu
                        value={reasoningEffort}
                        disabled={active}
                        icon={<Brain size={14} />}
                        ariaLabel={t("思考の深さ")}
                        onChange={onReasoningEffortChange ?? (() => {})}
                        options={[
                          {
                            value: "",
                            label: t("アシスタント既定"),
                          },
                          { value: "low", label: "low" },
                          { value: "medium", label: "medium" },
                          { value: "high", label: "high" },
                          { value: "xhigh", label: "xhigh" },
                          { value: "max", label: "max" },
                        ]}
                      />
                    </div>
                  )}
                </section>
                <section className="assistant-section">
                  <h4 className="assistant-section-title">{t("文脈")}</h4>
                  <div className="assistant-setting-row">
                    <span>{t("プロジェクト")}</span>
                    <SelectMenu
                      value={selectedProject}
                      disabled={!!conversationId || temporaryMode}
                      icon={<FolderKanban size={14} />}
                      ariaLabel={t("プロジェクト")}
                      onChange={onSelectedProjectChange}
                      options={[
                        { value: "", label: t("なし") },
                        ...(projects || []).map((project) => ({
                          value: project.id,
                          label: project.data.name,
                        })),
                      ]}
                    />
                  </div>
                  <div className="assistant-setting-row assistant-toggle-row">
                    <span className="assistant-toggle-label">
                      <span>{t("調査モード")}</span>
                      <small id="research-mode-hint">
                        {t("Webを調べ、出典つきレポートを作成")}
                      </small>
                    </span>
                    <Toggle
                      checked={researchMode}
                      disabled={active || temporaryMode}
                      label={t("調査モード")}
                      describedBy="research-mode-hint"
                      onChange={onResearchModeChange}
                    />
                  </div>
                </section>
                <section className="assistant-section">
                  <h4 className="assistant-section-title">
                    {t("アシスタントと権限")}
                  </h4>
                  <div className="assistant-setting-row">
                    <span>{t("アシスタント")}</span>
                    <SelectMenu
                      value={agent}
                      icon={<UserCog size={14} />}
                      ariaLabel={t("アシスタント")}
                      onChange={onAgentChange}
                      options={[
                        { value: "", label: t("標準") },
                        ...(agents || []).map((a) => ({
                          value: a.id,
                          label: a.data.name,
                        })),
                      ]}
                    />
                  </div>
                  <div
                    className="assistant-permissions"
                    title={t("現在のアシスタントに適用されるTool権限")}
                  >
                    <ShieldCheck size={14} />
                    <span>
                      {t("ツール権限: 許可")} {permissionCounts.allow || 0}{" "}
                      {t("· 確認")} {permissionCounts.ask || 0} {t("· 拒否")}{" "}
                      {permissionCounts.deny || 0}
                    </span>
                  </div>
                  <ModeStatus
                    mode={mode}
                    model={selected}
                    agent={selectedAgent}
                    budget={
                      active && run?.mode === mode ? run.budget : undefined
                    }
                    reasoningEffort={reasoningEffort}
                  />
                </section>
              </div>
            </div>
          </details>
          <div className="composer-actions">
            {uploading && (
              <span className="send-hint" role="status">
                {t("アップロード中…")}
              </span>
            )}
            <span className="send-hint">
              {sendShortcut === "modifier"
                ? t("{mod}+Enterで送信 / Enterで改行", { mod: modKey() })
                : t("Enterで送信 / Shift+Enterで改行")}
            </span>
            <button
              type="button"
              className="icon"
              aria-label={t("添付")}
              onClick={() => fileRef.current?.click()}
            >
              <Paperclip size={18} />
            </button>
            <input
              ref={fileRef}
              hidden
              type="file"
              multiple
              accept="image/*,.txt,.md,.pdf"
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files || []);
                e.currentTarget.value = "";
                onAttach(files);
              }}
            />
            {active ? (
              <>
                <button
                  type="button"
                  className="send"
                  aria-label={t("停止")}
                  title={t("停止")}
                  onClick={onStop}
                >
                  <Square size={15} />
                </button>
                <button
                  type="button"
                  className="send steer"
                  aria-label={t("実行中に追加指示を送る")}
                  title={t("実行中に追加指示を送る")}
                  disabled={!text.trim() || steeringBusy}
                  onClick={() => void steer()}
                >
                  <ArrowUp size={19} />
                </button>
              </>
            ) : (
              <button
                className="send"
                aria-label={t("送信")}
                aria-keyshortcuts={
                  sendShortcut === "modifier"
                    ? "meta+Enter ctrl+Enter"
                    : "Enter meta+Enter ctrl+Enter"
                }
                disabled={
                  busy ||
                  uploading ||
                  needsProviderSetup ||
                  (!text.trim() && !attachments.length)
                }
              >
                <ArrowUp size={19} />
              </button>
            )}
          </div>
        </div>
      </form>
      <p className="composer-foot">
        {t(
          "MIX agent の回答には誤りが含まれることがあります。重要な情報は確認してください。",
        )}
      </p>
    </div>
  );
}

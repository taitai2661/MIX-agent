/// Local state for the composer: draft persistence, attachments, the
/// mention/slash popovers, ArrowUp history and the keyboard contract.
///
/// The component keeps layout and model-derived copy; everything that mutates
/// the draft or reads the textarea selection lives here so `Composer.tsx` stays
/// a composition of the toolbar, attachment row and textarea.

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
  SetStateAction,
} from "react";
import {
  clearComposerDraft,
  loadComposerDraft,
  saveComposerDraft,
} from "@/lib/drafts";
import { t } from "@/lib/i18n";
import {
  matchMention,
  mentionInsertText,
  type MentionCandidate,
} from "@/lib/mention";
import { loadPromptHistory, pushPromptHistory } from "@/lib/promptHistory";
import { subscribePromptInsert } from "@/lib/promptInsert";
import type { SendShortcut } from "@/lib/ui";
import type { ModelView } from "@/lib/types";
import { ALL_MODES } from "./composerModes";
import type {
  ComposerMode,
  ComposerProps,
  DraftAttachment,
} from "./composerTypes";
import type { SlashCommand } from "./SlashCommandPopover";
import { useAttachments } from "./useAttachments";
import { useVoiceInput } from "./useVoiceInput";

/**
 * Collect pasted images synchronously, while the paste event is still being
 * dispatched. `preventDefault()` is only effective inside that same tick, so
 * the caller must be able to decide before any async file reading starts.
 * `clipboardData.files` covers Explorer/Finder drops; a screenshot copied with
 * PrintScreen / Cmd-Shift-Ctrl-4 usually arrives only as an `items` entry with
 * an empty `files` list, hence both sources are read and de-duplicated.
 */
export function collectPasteImages(e: {
  clipboardData?: DataTransfer | null;
}): File[] {
  const dt = e.clipboardData;
  if (!dt) return [];
  const fromFiles = [...(dt.files ?? [])].filter((f) =>
    f.type.startsWith("image/"),
  );
  const fromItems: File[] = [];
  if (typeof dt.items !== "undefined") {
    for (const item of [...dt.items]) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) fromItems.push(f);
      }
    }
  }
  const seen = new Set<string>();
  return [...fromFiles, ...fromItems].filter((f) => {
    const key = `${f.name}:${f.size}:${f.lastModified}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface UseComposerStateArgs {
  setMode: (mode: ComposerMode) => void;
  allowedModes?: ReadonlyArray<ComposerMode>;
  draftKey: string | null;
  /** Root of the active project; enables the `@` mention popover. */
  rootPath: string | null;
  sendShortcut: SendShortcut;
  busy: boolean;
  modelId: string;
  setModelId: (id: string) => void;
  selectedModel: ModelView | undefined;
  staleModel: boolean;
  onSend: ComposerProps["onSend"];
  onSteer?: ComposerProps["onSteer"];
}

export interface ComposerState {
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  /** Typing resets ArrowUp history recall without touching the stored draft. */
  onDraftChange: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  attachments: DraftAttachment[];
  attachError: string | null;
  attaching: boolean;
  addImageFiles: (files: Iterable<File>) => Promise<void>;
  onAttach: () => Promise<void>;
  removeAttachment: (index: number) => void;
  temporaryMode: boolean;
  setTemporaryMode: (value: boolean) => void;
  allowTools: boolean;
  setAllowTools: (value: boolean) => void;
  isDragging: boolean;
  setIsDragging: Dispatch<SetStateAction<boolean>>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  mentionQuery: string | null;
  mentionIndex: number;
  setMentionQuery: (query: string | null) => void;
  setMentionIndex: Dispatch<SetStateAction<number>>;
  slashQuery: string | null;
  slashIndex: number;
  setSlashQuery: (query: string | null) => void;
  setSlashIndex: Dispatch<SetStateAction<number>>;
  checkMention: () => void;
  checkSlash: () => void;
  onSelectMention: (candidate: MentionCandidate) => void;
  onSelectSlashCommand: (command: SlashCommand) => void;
  onInsertMention: () => void;
  handleDropFiles: (files: File[]) => Promise<void>;
  onSubmit: () => Promise<void>;
  onKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  hasImage: boolean;
  visionWarning: boolean;
  /** Auto switched to the `auto` pseudo-model because the explicit pick has
   *  no vision. Shown as a badge so the switch is not silent. */
  autoVisionActive: boolean;
  screenshotAvailable: boolean;
  captureScreenshot: () => Promise<void>;
  sendDisabledReason: string | null;
  canSend: boolean;
  listening: boolean;
  toggleVoiceInput: () => void;
  speechSupported: boolean;
  /** Recognition failure (permission denied, no speech, …) shown as an Alert. */
  voiceError: string | null;
}

export function useComposerState({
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
}: UseComposerStateArgs): ComposerState {
  const [draft, setDraft] = useState(() => loadComposerDraft(draftKey));
  const {
    attachments,
    attachError,
    attaching,
    addImageFiles,
    onAttach,
    captureScreenshot: captureScreenshotInner,
    screenshotAvailable,
    removeAttachment,
    removeAttachments,
    clearAttachments,
  } = useAttachments();
  const { listening, toggleVoiceInput, speechSupported, voiceError } =
    useVoiceInput(draft, setDraft);
  const [temporaryMode, setTemporaryMode] = useState(false);
  const [allowTools, setAllowTools] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const compositionEndTimestampRef = useRef(0);
  const draftKeyRef = useRef<string | null>(draftKey);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // Set while the first send of a brand-new thread is in flight. The chat pane
  // creates the conversation before the request resolves, so `draftKey` flips
  // from `new:<surface>` (or "none" in tests) to the new id mid-send. That is
  // not a user thread switch: the sent text must be cleared from the new-thread
  // slot, and anything typed while waiting has to survive into the new thread
  // instead of being saved behind.
  const pendingAdoptionRef = useRef<string | null>(null);
  const lastSentTextRef = useRef<string | null>(null);

  const historyIndexRef = useRef<number>(-1);
  const historyDraftRef = useRef<string>("");

  const onDraftChange = (value: string) => {
    setDraft(value);
    historyIndexRef.current = -1;
  };

  const onCompositionStart = () => {
    isComposingRef.current = true;
  };

  const onCompositionEnd = () => {
    isComposingRef.current = false;
    compositionEndTimestampRef.current = Date.now();
  };

  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const checkMention = useCallback(() => {
    const el = textareaRef.current;
    if (!el) {
      setMentionQuery(null);
      return;
    }
    const pos = el.selectionStart;
    const query = matchMention(el.value.slice(0, pos));
    setMentionQuery(query);
  }, []);

  // Switching projects changes which files the picker can offer. Re-run the
  // detection so an already-open popover reloads from the new workspace.
  useEffect(() => {
    checkMention();
  }, [rootPath, checkMention]);

  const onSelectMention = useCallback((candidate: MentionCandidate) => {
    const el = textareaRef.current;
    if (!el) return;
    const pos = el.selectionStart;
    const textBefore = el.value.slice(0, pos);
    const textAfter = el.value.slice(pos);
    const query = matchMention(textBefore);
    if (query === null) return;

    const replaceStart = pos - query.length - 1;
    const inserted = mentionInsertText(candidate);
    const newText = el.value.slice(0, replaceStart) + inserted + textAfter;
    setDraft(newText);
    setMentionQuery(null);

    requestAnimationFrame(() => {
      el.focus();
      const nextPos = replaceStart + inserted.length;
      el.setSelectionRange(nextPos, nextPos);
    });
  }, []);

  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);

  // A new query replaces the result list, so the old highlight may point past
  // its end. Restart at the top whenever the query changes.
  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery]);
  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery]);

  const checkSlash = useCallback(() => {
    const el = textareaRef.current;
    if (!el) {
      setSlashQuery(null);
      return;
    }
    const pos = el.selectionStart;
    const textBefore = el.value.slice(0, pos);
    const match = textBefore.match(/(?:^|\s)\/([a-zA-Z0-9_-]*)$/);
    if (match) {
      setSlashQuery(match[1]);
    } else {
      setSlashQuery(null);
    }
  }, []);

  const onSelectSlashCommand = useCallback(
    (command: SlashCommand) => {
      const el = textareaRef.current;
      if (!el) return;
      // Commands that name a run mode switch the composer first, so "present a
      // plan" runs with the engine's read-only rules instead of only inserting
      // a prompt that the agent is free to ignore.
      if (command.mode) setMode(command.mode);
      const pos = el.selectionStart;
      const textBefore = el.value.slice(0, pos);
      const textAfter = el.value.slice(pos);
      const match = textBefore.match(/(?:^|\s)\/([a-zA-Z0-9_-]*)$/);
      if (!match) return;

      const replaceStart = pos - match[1].length - 1;
      const newText =
        el.value.slice(0, replaceStart) + command.prompt + textAfter;
      setDraft(newText);
      setSlashQuery(null);

      requestAnimationFrame(() => {
        el.focus();
        const nextPos = replaceStart + command.prompt.length;
        el.setSelectionRange(nextPos, nextPos);
      });
    },
    [setMode],
  );

  const onInsertMention = () => {
    const el = textareaRef.current;
    if (!el) return;
    const pos = el.selectionStart;
    const textBefore = el.value.slice(0, pos);
    const textAfter = el.value.slice(pos);
    const prefix =
      textBefore.length > 0 && !textBefore.endsWith(" ") ? " @" : "@";
    setDraft(textBefore + prefix + textAfter);
    setMentionQuery("");
    requestAnimationFrame(() => {
      el.focus();
      const nextPos = pos + prefix.length;
      el.setSelectionRange(nextPos, nextPos);
    });
  };

  const handleDropFiles = useCallback(
    async (files: File[]) => {
      const images = files.filter((f) => f.type.startsWith("image/"));
      const nonImages = files.filter((f) => !f.type.startsWith("image/"));
      if (images.length > 0) {
        await addImageFiles(images);
      }
      if (nonImages.length > 0) {
        for (const file of nonImages) {
          if (file.size <= 128 * 1024) {
            try {
              const text = await file.text();
              setDraft((prev) => {
                const prefix = prev ? prev + "\n\n" : "";
                return `${prefix}# ${file.name}\n\`\`\`\n${text}\n\`\`\``;
              });
            } catch {
              setDraft((prev) =>
                prev ? `${prev} @${file.name}` : `@${file.name} `,
              );
            }
          } else {
            setDraft((prev) =>
              prev ? `${prev} @${file.name}` : `@${file.name} `,
            );
          }
        }
      }
    },
    [addImageFiles],
  );

  const captureScreenshot = useCallback(async () => {
    await captureScreenshotInner();
  }, [captureScreenshotInner]);

  // Per-render helpers used by the draft-switch effect below. They are
  // recreated every render (`clearAttachments` is a plain closure in
  // `useAttachments`), so naming them in that effect's dep array would wipe
  // the current draft on every keystroke. The ref (written in its own effect,
  // never during render) keeps the dep list to the draft slot alone while
  // staying `exhaustive-deps`-clean with no disable comment.
  const switchHelpersRef = useRef({
    clearAttachments,
    setTemporaryMode,
    setAllowTools,
  });
  useEffect(() => {
    switchHelpersRef.current = {
      clearAttachments,
      setTemporaryMode,
      setAllowTools,
    };
  }, [clearAttachments, setTemporaryMode, setAllowTools]);

  // Draft persistence: one slot per conversation, via `lib/drafts.ts`
  // (best-effort, timestamped, expires after 30 days). Switching threads used
  // to either drop the draft or leak it into the next thread. The ref dance
  // avoids persisting the freshly-restored text of the new thread back into the
  // old thread's slot.
  useEffect(() => {
    const key = draftKey;
    if (key !== draftKeyRef.current) {
      const prev = draftKeyRef.current;
      const current = draftRef.current;
      // A first send adopts the conversation it just created: the key flips
      // mid-request, but the composer is still the same logical draft. Clear
      // the sent slot and carry anything typed while waiting into the new
      // thread. Treating it as a thread switch used to write the just-sent
      // prompt back into the "new chat" slot (where it reappeared on the next
      // new chat) and clear a screenshot that was still being uploaded.
      const adopting =
        pendingAdoptionRef.current !== null &&
        pendingAdoptionRef.current === prev &&
        key !== prev;
      if (adopting) {
        pendingAdoptionRef.current = null;
        const sent = lastSentTextRef.current;
        lastSentTextRef.current = null;
        draftKeyRef.current = key;
        if (current && current !== sent) {
          // Text typed while the request was in flight belongs to the new
          // thread; keep it rather than loading over it.
          saveComposerDraft(key, current);
        } else {
          clearComposerDraft(prev);
          setDraft(loadComposerDraft(key));
        }
        return;
      }
      lastSentTextRef.current = null;
      // Persist the old thread's text outside the state updater (updaters
      // must be pure; side-effects here double-fire under StrictMode).
      if (prev !== undefined) {
        if (current) saveComposerDraft(prev, current);
        else clearComposerDraft(prev);
      }
      draftKeyRef.current = key;
      setDraft(loadComposerDraft(key));
      // Attachments and the per-send switches are not part of the saved draft.
      // Carrying them across a thread switch silently included one task's
      // screenshot (or an armed temporary mode) in the next task's message.
      // Read through the ref above so this effect stays keyed on the slot.
      const helpers = switchHelpersRef.current;
      helpers.clearAttachments();
      helpers.setTemporaryMode(false);
      helpers.setAllowTools(false);
    }
    // Keyed on the draft slot only by construction: everything else the body
    // touches is a module import, a stable `setState`, or a ref — all of
    // which `exhaustive-deps` accepts without listing.
  }, [draftKey]);

  useEffect(() => {
    const key = draftKeyRef.current;
    // Keystrokes fire per character; debounce the write so typing doesn't
    // hit storage (a synchronous disk read) on every frame.
    const timer = window.setTimeout(() => {
      if (draft) saveComposerDraft(key, draft);
      else clearComposerDraft(key);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [draft]);

  // Focus the box on first mount so the user can type immediately.
  useEffect(() => {
    const id = window.requestAnimationFrame(() => textareaRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, []);

  // Grow the textarea with its content, bounded by the `max-h-56` class.
  // Written as a `field-sizing` opt-out rather than a pixel write: setting
  // `style.height` fought the `min-h-16`/`max-h-56` classes, which is how the
  // box ended up taller than its cap on long drafts.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, 224);
    el.style.height = `${next}px`;
  }, [draft]);

  // Welcome chips (or external callers) pre-fill or append to the draft through
  // the typed prompt-insert store instead of threading state through ChatPane.
  useEffect(() => {
    const onInsert = (request: {
      text: string;
      mode?: ComposerMode;
      append?: boolean;
    }) => {
      if (typeof request?.text === "string") {
        if (request.append) {
          setDraft((prev) => {
            const trimmed = prev.trimEnd();
            return trimmed ? `${trimmed} ${request.text}` : request.text;
          });
        } else {
          setDraft(request.text);
        }
      }
      // A greeting picked on one surface may name a mode the current surface
      // does not expose (e.g. "thinking" after switching to Desktop-Agent), so
      // only apply a mode that is actually allowed here.
      if (request?.mode) {
        const allowed =
          allowedModes && allowedModes.length > 0
            ? allowedModes
            : ALL_MODES.map((m) => m.id);
        if ((allowed as readonly string[]).includes(request.mode))
          setMode(request.mode);
      }
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    };
    return subscribePromptInsert(onInsert);
  }, [setMode, allowedModes]);

  const isAutoModel = modelId === "auto";
  const hasImage = attachments.some((a) => a.mime_type.startsWith("image/"));
  // Auto vision自動切替: 画像が付いたのに明示モデルがVisionなしなら `auto`
  // に寄せる (`auto` は has_image 時にVision候補だけから選ぶ)。手動で戻した
  // 意思は尊重するため、戻した後はそのスレッドでは再切替しない。添付が全部
  // 外れたら元のモデルに戻してバッジを消す。
  const [autoVisionActive, setAutoVisionActive] = useState(false);
  const prevModelIdRef = useRef<string | null>(null);
  const autoOptOutRef = useRef(false);
  // Opt-out detection MUST be declared before the auto-switch effect below.
  // React runs effects in declaration order against the same render snapshot:
  // when the user manually leaves `auto`, the auto-switch effect would still
  // see `autoOptOutRef.current === false` and call setModelId("auto") if it ran
  // first, reverting the user's pick before this flag was ever set. Any manual
  // pick counts (not just a non-vision one) — otherwise removing the image
  // would restore an older model over a vision-capable model the user chose.
  useEffect(() => {
    if (autoVisionActive && hasImage && !isAutoModel && selectedModel) {
      autoOptOutRef.current = true;
      setAutoVisionActive(false);
      prevModelIdRef.current = null;
    }
  }, [autoVisionActive, hasImage, isAutoModel, selectedModel]);
  useEffect(() => {
    if (!hasImage) {
      autoOptOutRef.current = false;
      if (autoVisionActive && prevModelIdRef.current) {
        const restore = prevModelIdRef.current;
        prevModelIdRef.current = null;
        setAutoVisionActive(false);
        setModelId(restore);
      } else if (autoVisionActive) {
        setAutoVisionActive(false);
        prevModelIdRef.current = null;
      }
      return;
    }
    if (
      !isAutoModel &&
      selectedModel &&
      !selectedModel.supports_vision &&
      !autoOptOutRef.current
    ) {
      if (prevModelIdRef.current == null) prevModelIdRef.current = modelId;
      setAutoVisionActive(true);
      setModelId("auto");
    }
    // Adding `modelId`/`setModelId` is loop-safe: the only write sets the id
    // to `"auto"`, which flips `isAutoModel` true and disarms both branches on
    // the re-run. The effect stays quiet on plain draft keystrokes because no
    // listed dep changes then.
  }, [
    hasImage,
    isAutoModel,
    selectedModel,
    modelId,
    setModelId,
    autoVisionActive,
  ]);
  // Auto resolves to a vision-capable model when an image is attached, so the
  // warning only applies to an explicitly picked model without vision.
  // 自動切替が効いた直後は isAuto なので警告は出ない。手動で戻した場合は
  // autoVisionActive が落ちているため警告が復活する。
  const visionWarning =
    hasImage &&
    !isAutoModel &&
    selectedModel != null &&
    !selectedModel.supports_vision;
  const sendDisabledReason = busy
    ? t("実行中です")
    : staleModel
      ? t("選択したモデルが利用できません")
      : visionWarning
        ? t("画像を添付するにはVision対応モデルを選択してください")
        : draft.trim().length === 0
          ? t("メッセージを入力してください")
          : !modelId
            ? t("モデルを選択してください")
            : null;
  const canSend =
    draft.trim().length > 0 &&
    !busy &&
    !!modelId &&
    !staleModel &&
    (!hasImage ||
      isAutoModel ||
      !selectedModel ||
      selectedModel.supports_vision);

  const submit = async () => {
    // While a Run is working, Enter sends the text as an interjection instead
    // of being ignored. The draft is only cleared once the backend accepted it.
    if (busy) {
      const trimmed = draft.trim();
      if (!trimmed || !onSteer) return;
      try {
        await onSteer(trimmed);
      } catch {
        textareaRef.current?.focus();
        return;
      }
      pushPromptHistory(trimmed);
      historyIndexRef.current = -1;
      historyDraftRef.current = "";
      setDraft("");
      clearComposerDraft(draftKeyRef.current);
      textareaRef.current?.focus();
      return;
    }
    if (!canSend) return;
    const trimmed = draft.trim();
    const sendKey = draftKeyRef.current;
    // Snapshot the attachments by identity: an image added while the request is
    // in flight is not part of this send and must not be cleared with it.
    const sentAttachments = attachments;
    lastSentTextRef.current = trimmed;
    // The production draft key is `activeConversationId ?? new:${surface}`;
    // "none" only exists in tests. Match the real sentinel too, otherwise the
    // first send is treated as a thread switch and clears newly added
    // attachments / typed text while the request is in flight.
    if (sendKey === "none" || sendKey?.startsWith("new:")) {
      pendingAdoptionRef.current = sendKey;
    }
    const pending = onSend(trimmed, sentAttachments, {
      temporaryMode,
      allowTools,
    });
    if (pending && typeof (pending as Promise<unknown>).then === "function") {
      try {
        await pending;
      } catch {
        // Keep the prompt and its attachments so the user can retry. The error is
        // surfaced by the mutation's ErrorBox above the composer.
        pendingAdoptionRef.current = null;
        lastSentTextRef.current = null;
        textareaRef.current?.focus();
        return;
      }
    }
    // A temporary turn must not leave the prompt in the local ArrowUp history.
    // The same promise ("この送信は保存されません") applies here, not only to
    // the database transcript.
    if (!temporaryMode) pushPromptHistory(trimmed);
    historyIndexRef.current = -1;
    historyDraftRef.current = "";
    // Only clear the text that was actually sent. The composer stays editable
    // while the request is in flight, and an unconditional clear erased a new
    // message the user had already started typing.
    if (draftRef.current.trim() === trimmed) setDraft("");
    removeAttachments(sentAttachments);
    // Clear the slot the send *started* in. After a first send the pane has
    // already moved `draftKey` to the new conversation, and clearing only that
    // new slot left the sent prompt behind in "none" for the next new chat.
    clearComposerDraft(sendKey);
    // Temporary mode is per-send: leaving it on would silently discard the next
    // turn's transcript too.
    setTemporaryMode(false);
    setAllowTools(false);
    textareaRef.current?.focus();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const isImeComposing =
      e.nativeEvent.isComposing ||
      isComposingRef.current ||
      e.keyCode === 229 ||
      Date.now() - compositionEndTimestampRef.current < 60;

    if (mentionQuery !== null) {
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => {
          const count = document.querySelectorAll("[data-mention-item]").length;
          return count > 0 ? Math.min(i + 1, count - 1) : 0;
        });
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (
        (e.key === "Enter" || e.key === "Tab") &&
        !e.shiftKey &&
        !isImeComposing
      ) {
        const items = document.querySelectorAll("[data-mention-item]");
        // Results can arrive late or shrink while the popover is open; clamp
        // the highlight instead of falling through to "send the raw @query".
        const active = items[Math.min(mentionIndex, items.length - 1)] as
          | HTMLElement
          | undefined;
        if (active) {
          e.preventDefault();
          active.click();
          return;
        }
        // Results may still be loading or empty. Keep the incomplete `@…`
        // token in the draft instead of submitting it as a literal prompt.
        e.preventDefault();
        return;
      }
    }

    if (slashQuery !== null && mentionQuery === null) {
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashQuery(null);
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => {
          const count = document.querySelectorAll("[data-slash-item]").length;
          return count > 0 ? Math.min(i + 1, count - 1) : 0;
        });
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (
        (e.key === "Enter" || e.key === "Tab") &&
        !e.shiftKey &&
        !isImeComposing
      ) {
        const items = document.querySelectorAll("[data-slash-item]");
        const active = items[Math.min(slashIndex, items.length - 1)] as
          | HTMLElement
          | undefined;
        if (active) {
          e.preventDefault();
          active.click();
          return;
        }
        // `/unknown` matches nothing: submitting it as literal text is never
        // what the user meant. Keep the token in the draft instead (the empty
        // popover explains why there is nothing to select).
        if (e.key === "Enter") e.preventDefault();
      }
    }

    if (mentionQuery === null && slashQuery === null && !isImeComposing) {
      if (e.key === "ArrowUp") {
        const el = textareaRef.current;
        const inHistory = historyIndexRef.current >= 0;
        const atStart =
          inHistory ||
          !el ||
          (el.selectionStart === 0 && el.selectionEnd === 0);
        if (atStart) {
          const history = loadPromptHistory();
          if (history.length > 0) {
            const nextIndex = Math.min(
              historyIndexRef.current + 1,
              history.length - 1,
            );
            if (nextIndex !== historyIndexRef.current) {
              if (historyIndexRef.current === -1) {
                historyDraftRef.current = draft;
              }
              historyIndexRef.current = nextIndex;
              e.preventDefault();
              setDraft(history[nextIndex]);
            }
          }
        }
      } else if (e.key === "ArrowDown" && historyIndexRef.current >= 0) {
        const nextIndex = historyIndexRef.current - 1;
        e.preventDefault();
        if (nextIndex >= 0) {
          const history = loadPromptHistory();
          historyIndexRef.current = nextIndex;
          setDraft(history[nextIndex]);
        } else {
          historyIndexRef.current = -1;
          setDraft(historyDraftRef.current);
        }
      }
    }

    if (e.key === "Enter" && !isImeComposing) {
      if (sendShortcut === "modifier") {
        // Modifier mode: Cmd+Enter or Ctrl+Enter sends; regular Enter inserts newline.
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          void submit();
        }
      } else {
        // Enter mode: Enter sends (unless Shift is pressed); Cmd/Ctrl+Enter also sends.
        if (e.metaKey || e.ctrlKey || !e.shiftKey) {
          e.preventDefault();
          void submit();
        }
      }
    }
  };

  return {
    draft,
    setDraft,
    onDraftChange,
    onCompositionStart,
    onCompositionEnd,
    attachments,
    attachError,
    attaching,
    addImageFiles,
    onAttach,
    removeAttachment,
    temporaryMode,
    setTemporaryMode,
    allowTools,
    setAllowTools,
    isDragging,
    setIsDragging,
    textareaRef,
    mentionQuery,
    mentionIndex,
    setMentionQuery,
    setMentionIndex,
    slashQuery,
    slashIndex,
    setSlashQuery,
    setSlashIndex,
    checkMention,
    checkSlash,
    onSelectMention,
    onSelectSlashCommand,
    onInsertMention,
    handleDropFiles,
    captureScreenshot,
    screenshotAvailable,
    onSubmit: submit,
    onKeyDown,
    hasImage,
    visionWarning,
    autoVisionActive,
    sendDisabledReason,
    canSend,
    listening,
    toggleVoiceInput,
    speechSupported,
    voiceError,
  };
}

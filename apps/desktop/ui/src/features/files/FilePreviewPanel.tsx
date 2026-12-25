import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, Undo2 } from "lucide-react";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";
import { useToasts } from "@/lib/toast";
import { useUi } from "@/lib/ui";
import { noteEdit } from "./recentEdits";
import { CodeEditor } from "./CodeEditor";
import {
  clearFileDraft,
  createFileDraftScheduler,
  fileDraftKey,
  loadFileDraft,
} from "@/lib/fileDrafts";
import { useActiveRoot } from "@/lib/queries";
import { PanelHeader, PANEL_BODY } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorAlert, ListSkeleton } from "@/components/shared";
import { useConfirm } from "@/components/ui/dialog";

/** Read-only preview of one project file. */
interface SaveVars {
  root: string;
  path: string;
  content: string;
  expectedMtimeMs: number | null;
}

export function FilePreviewPanel() {
  const root = useActiveRoot();
  const path = useUi((s) => s.filePreviewPath);
  const highlightLine = useUi((s) => s.filePreviewLine);
  const closeRightPanel = useUi((s) => s.closeRightPanel);
  const setView = useUi((s) => s.setView);
  const queryClient = useQueryClient();
  const pushToast = useToasts((s) => s.push);
  const { confirm, dialog } = useConfirm();
  const [draft, setDraftState] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const initializedKeyRef = useRef<string | null>(null);
  const editVersionRef = useRef(0);
  const [draftError, setDraftError] = useState<string | null>(null);
  const key = root && path ? fileDraftKey(root, path) : null;
  const schedulerRef = useRef<ReturnType<
    typeof createFileDraftScheduler
  > | null>(null);
  if (!schedulerRef.current) {
    schedulerRef.current = createFileDraftScheduler({
      onPersist: (event) => {
        if (event.result.ok) {
          setDraftError(null);
        } else {
          setDraftError(
            event.result.reason === "too-large"
              ? t("このファイルは大きすぎるため下書きを保存できませんでした。")
              : t(
                  "下書きを保存できませんでした。ストレージの空き容量を確認してください。",
                ),
          );
        }
      },
    });
  }
  const scheduler = schedulerRef.current;

  const file = useQuery({
    queryKey: ["workspace_file", root, path],
    queryFn: () => api.readWorkspaceFile(root!, path!),
    enabled: !!root && !!path,
    // The editor owns the document while it is open; polling or refocus
    // refetches must not silently overwrite an unsaved draft.
    staleTime: Infinity,
  });

  // Adopt the loaded content (or a remembered unsaved draft) as the editable
  // document once per (root, path). Later `loadedContent` updates (save
  // `setQueryData`, background refetch) must not clobber newer in-memory edits.
  const loadedContent = file.data?.content;
  useEffect(() => {
    if (!key || !root || !path) {
      initializedKeyRef.current = null;
      draftRef.current = null;
      setDraftState(null);
      return;
    }
    if (loadedContent === undefined) {
      if (initializedKeyRef.current !== key) {
        initializedKeyRef.current = null;
        draftRef.current = null;
        setDraftState(null);
      }
      return;
    }
    if (initializedKeyRef.current === key) return;
    initializedKeyRef.current = key;
    editVersionRef.current += 1;
    setDraftError(null);
    const remembered = loadFileDraft(root, path);
    const next = remembered ?? loadedContent;
    draftRef.current = next;
    setDraftState(next);
  }, [key, loadedContent, path, root]);

  // Flush a pending debounced draft when switching files or unmounting.
  useEffect(
    () => () => {
      scheduler.flush();
    },
    [key, scheduler],
  );

  const setDraft = (value: string) => {
    draftRef.current = value;
    editVersionRef.current += 1;
    setDraftState(value);
    if (!root || !path) return;
    if (loadedContent !== undefined && value === loadedContent) {
      scheduler.cancel();
      setDraftError(null);
      clearFileDraft(root, path);
    } else {
      scheduler.schedule(root, path, value);
    }
  };

  const save = useMutation({
    mutationFn: async (vars: SaveVars) => {
      const mtime = await api.writeWorkspaceFile(
        vars.root,
        vars.path,
        vars.content,
        vars.expectedMtimeMs,
      );
      return { mtime, vars };
    },
    onSuccess: ({ mtime, vars }) => {
      noteEdit(vars.root, vars.path);
      pushToast({ message: t("保存しました") });
      const savedKey = fileDraftKey(vars.root, vars.path);
      const currentKey = root && path ? fileDraftKey(root, path) : null;
      if (currentKey === savedKey) {
        const latest = draftRef.current;
        if (latest === vars.content) {
          // The user did not keep typing while the save was in flight.
          scheduler.cancel();
          setDraftError(null);
          clearFileDraft(vars.root, vars.path);
        } else if (latest !== null && !scheduler.hasPending()) {
          // Newer in-memory edits survive; make sure they are still queued.
          scheduler.schedule(vars.root, vars.path, latest);
        }
      } else if (loadFileDraft(vars.root, vars.path) === vars.content) {
        // The user moved to another file while the old save was in flight.
        clearFileDraft(vars.root, vars.path);
      }
      queryClient.setQueryData(
        ["workspace_file", vars.root, vars.path],
        (previous: unknown) => ({
          ...(typeof previous === "object" && previous !== null
            ? previous
            : { path: vars.path, truncated: false, is_binary: false }),
          content: vars.content,
          mtime_ms: mtime,
        }),
      );
      void queryClient.invalidateQueries({ queryKey: ["git_status"] });
      void queryClient.invalidateQueries({ queryKey: ["git_status_all"] });
    },
  });

  const dirty =
    draft !== null && loadedContent !== undefined && draft !== loadedContent;

  // Persisted drafts survive a reload, but a native Tauri close can still
  // terminate the WebView without warning. Best-effort guard for reloads and
  // any WebView that honours `beforeunload` (same approach as settings drafts).
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const saveNow = () => {
    if (!root || !path || draft === null) return;
    scheduler.flush();
    save.mutate({
      root,
      path,
      content: draft,
      expectedMtimeMs: file.data?.mtime_ms ?? null,
    });
  };

  const discardAndReload = async () => {
    if (!root || !path) return;
    const requestKey = key;
    const version = editVersionRef.current;
    scheduler.cancel();
    clearFileDraft(root, path);
    setDraftError(null);
    save.reset();
    draftRef.current = loadedContent ?? null;
    setDraftState(loadedContent ?? null);
    const result = await file.refetch();
    if (
      initializedKeyRef.current !== requestKey ||
      editVersionRef.current !== version
    ) {
      return;
    }
    const fresh = result.data?.content;
    if (fresh !== undefined) {
      draftRef.current = fresh;
      setDraftState(fresh);
    }
  };

  const requestClose = () => {
    if (!dirty) {
      closeRightPanel();
      return;
    }
    void confirm({
      title: t("未保存の変更があります"),
      description: t(
        "変更を保存せずに閉じますか？破棄した内容は元に戻せません。",
      ),
      confirmLabel: t("破棄して閉じる"),
      tone: "danger",
    }).then((ok) => {
      if (ok) {
        scheduler.cancel();
        if (root && path) clearFileDraft(root, path);
        closeRightPanel();
      }
    });
  };

  const header = (
    <PanelHeader
      icon={<FileText size={14} />}
      title={dirty ? `${path ?? ""} ${t("（未保存）")}` : (path ?? "")}
      onClose={requestClose}
      trailing={
        <div className="flex items-center gap-1">
          {dirty && (
            <Button
              variant="ghost"
              size="icon-sm"
              title={t("変更を破棄して再読み込み")}
              aria-label={t("変更を破棄して再読み込み")}
              onClick={() => void discardAndReload()}
            >
              <Undo2 size={12} />
            </Button>
          )}
          <Button
            size="sm"
            variant={dirty ? "primary" : "ghost"}
            disabled={!dirty || save.isPending || !root || !path}
            onClick={saveNow}
            title={t("保存 (⌘S / Ctrl+S)")}
          >
            {save.isPending ? t("保存中…") : t("保存")}
          </Button>
        </div>
      }
    />
  );

  if (!root || !path) {
    return (
      <>
        {dialog}
        {header}
        <div className={PANEL_BODY}>
          <EmptyState
            title={t("プロジェクトにフォルダを設定してください")}
            action={
              <Button size="sm" onClick={() => setView("projects")}>
                {t("プロジェクト")}
              </Button>
            }
          />
        </div>
      </>
    );
  }

  return (
    <>
      {dialog}
      {header}
      {file.isPending ? (
        <div className={PANEL_BODY}>
          <ListSkeleton rows={1} />
        </div>
      ) : file.isError ? (
        <div className={PANEL_BODY}>
          <ErrorAlert error={file.error} />
        </div>
      ) : file.data.is_binary ? (
        <div className={PANEL_BODY}>
          <EmptyState title={t("バイナリファイル")} />
        </div>
      ) : (
        <>
          {file.data.truncated && (
            <div className="shrink-0 border-b border-line bg-warning-soft px-3 py-1.5 text-xs text-warning">
              {t("ファイルが大きすぎるため冒頭のみ表示します")}
            </div>
          )}
          {save.isError && (
            <div className="shrink-0 border-b border-line px-3 py-1.5">
              <ErrorAlert error={save.error} />
            </div>
          )}
          {draftError && (
            <div
              role="status"
              className="shrink-0 border-b border-line bg-warning-soft px-3 py-1.5 text-xs text-warning"
            >
              {draftError}
            </div>
          )}
          <CodeEditor
            path={path}
            value={draft ?? file.data.content}
            onChange={setDraft}
            onSave={() => {
              if (dirty && !save.isPending) saveNow();
            }}
            onBlur={() => {
              scheduler.flush();
            }}
            readOnly={file.data.truncated}
            highlightLine={highlightLine}
          />
        </>
      )}
    </>
  );
}

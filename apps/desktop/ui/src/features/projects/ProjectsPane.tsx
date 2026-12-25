import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  FileText,
  Folder,
  FolderOpen,
  MessageSquare,
  Plus,
  Terminal,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/format";
import {
  CONVERSATIONS_QUERY_KEY,
  PROJECTS_QUERY_KEY,
  useConversationsForProject,
  useProjects,
} from "@/lib/queries";
import { pruneStaleActiveProject, useUi } from "@/lib/ui";
import { clearFileDraftsForRoot } from "@/lib/fileDrafts";
import { Card, Field, ListRow, Page, Row } from "@/components/layout";
import { DeleteIconButton } from "@/components/common";
import {
  EmptyState,
  ErrorBadge,
  ErrorBox,
  ListSkeleton,
} from "@/components/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ProjectView } from "@/lib/types";

const NAME_MAX = 100;
const INSTRUCTIONS_MAX = 20000;
const NOTES_SEPARATOR = "\n\n## MIX-agent Project Notes\n";
const SOURCES_MAX = 20;
const SOURCE_MAX = 20000;

export function ProjectsPane() {
  const queryClient = useQueryClient();
  const setConversationId = useUi((s) => s.setConversationId);
  const setView = useUi((s) => s.setView);
  const setActiveProjectId = useUi((s) => s.setActiveProjectId);
  const activeProjectId = useUi((s) => s.activeProjectId);
  const mode = useUi((s) => s.mode);
  const modelId = useUi((s) => s.modelId);
  const { confirm, dialog } = useConfirm();

  const projects = useProjects();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftRoot, setDraftRoot] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(
    null,
  );
  const [sourceDraft, setSourceDraft] = useState("");
  const [verifyDraft, setVerifyDraft] = useState<string | null>(null);
  const [formatDraft, setFormatDraft] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const conversations = useConversationsForProject(selectedId);

  const list = projects.data ?? [];
  const selected = list.find((p) => p.id === selectedId) ?? null;

  // A persisted `activeProjectId` can outlive its project (deleted from
  // another window, restored backup, …). Clear it as soon as the list that
  // proves it is gone has loaded.
  useEffect(() => {
    if (projects.data) pruneStaleActiveProject(projects.data.map((p) => p.id));
  }, [projects.data]);

  // A Spotlight result (or any caller that sets the active project) should
  // land on that project's detail, not just the list. `selectedId` stays the
  // local "what is open" state; activating is a separate user action.
  useEffect(() => {
    if (
      activeProjectId &&
      projects.data?.some((project) => project.id === activeProjectId)
    ) {
      setSelectedId(activeProjectId);
    }
  }, [activeProjectId, projects.data]);
  const linked = selected ? (conversations.data?.items ?? []) : [];

  // Keep the command drafts in step with the saved project. Keyed on the saved
  // values rather than every render, so typing is not overwritten by a refetch
  // that carries the same data.
  const savedVerify = selected?.verifyCommand ?? "";
  const savedFormat = selected?.formatCommand ?? "";
  useEffect(() => {
    setVerifyDraft(savedVerify);
  }, [selectedId, savedVerify]);
  useEffect(() => {
    setFormatDraft(savedFormat);
  }, [selectedId, savedFormat]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_QUERY_KEY });
  };

  const create = useMutation({
    mutationFn: () =>
      api.createProject({
        name: draftName.trim(),
        instructions: "",
        // Folder-first: the backend rejects a project without a directory.
        rootPath: draftRoot!,
        sources: [],
      }),
    onSuccess: (created) => {
      invalidate();
      setDraftName("");
      setDraftRoot(null);
      setActiveProjectId(created.id);
      setSelectedId(created.id);
      setNameDraft(created.name);
      setInstructionsDraft(created.instructions);
    },
  });

  const update = useMutation({
    mutationFn: (input: Parameters<typeof api.updateProject>[1]) =>
      api.updateProject(selected!.id, input),
    onSuccess: () => invalidate(),
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      const rootPath = list.find((p) => p.id === id)?.rootPath;
      return api.deleteProject(id).then(() => ({ id, rootPath }));
    },
    onSuccess: ({ id, rootPath }) => {
      invalidate();
      if (rootPath) clearFileDraftsForRoot(rootPath);
      if (selectedId === id) setSelectedId(null);
      // Deleting project B must not clear the workspace of project A.
      if (activeProjectId === id) setActiveProjectId(null);
    },
  });

  const pickFolder = async () => {
    const path = await api.pickFolder();
    if (path) {
      update.mutate({ rootPath: path });
    }
  };

  const pickDraftFolder = async () => {
    const path = await api.pickFolder();
    if (path) setDraftRoot(path);
  };

  const newChatInProject = async () => {
    if (!selected) return;
    setChatError(null);
    try {
      const created = await api.createConversation({
        mode,
        model_id: modelId,
        title: null,
        workspace_id: null,
        project_id: selected.id,
      });
      invalidate();
      setActiveProjectId(selected.id);
      setConversationId(created.id);
      setView("chat");
    } catch (err) {
      // Invoked with `void`, so a rejection used to surface only as an
      // unhandled rejection: the click simply appeared to do nothing.
      setChatError(errorMessage(err) || t("エラー"));
    }
  };

  const openDetail = (project: ProjectView) => {
    // Opening a project to read its instructions is not a workspace switch:
    // the old code rebound the agent's folder here, so simply browsing the
    // list could start the next task in the wrong directory.
    setSelectedId(project.id);
    setNameDraft(project.name);
    setInstructionsDraft(project.instructions);
    setSourceDraft("");
  };

  if (selected && nameDraft !== null && instructionsDraft !== null) {
    const [instructions, ...parts] = instructionsDraft.split(NOTES_SEPARATOR);
    const notes = parts.join(NOTES_SEPARATOR);
    const withNotes = (text: string) => (text ? NOTES_SEPARATOR + text : "");
    return (
      <Page
        title={selected.name}
        sub={selected.rootPath}
        actions={
          <Row className="flex-nowrap gap-1.5">
            {activeProjectId === selected.id ? (
              <Badge tone="brand" size="sm">
                {t("使用中")}
              </Badge>
            ) : (
              <Button
                variant="primary"
                size="sm"
                onClick={() => setActiveProjectId(selected.id)}
              >
                {t("このプロジェクトを使う")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSelectedId(null)}
            >
              <ChevronLeft size={12} /> {t("戻る")}
            </Button>
          </Row>
        }
      >
        <Card title={t("名前")} icon={<Folder size={13} />}>
          <Input
            maxLength={NAME_MAX}
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={() => {
              const next = nameDraft.trim();
              if (next && next !== selected.name) update.mutate({ name: next });
            }}
          />
        </Card>

        <Card title={t("フォルダ")} icon={<FolderOpen size={13} />}>
          <Row>
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted">
              {selected.rootPath}
            </code>
            <Button size="sm" onClick={() => void pickFolder()}>
              {t("フォルダを選択")}
            </Button>
          </Row>
          <p className="m-0 text-xs text-faint">
            {t("このフォルダがエージェントの作業ディレクトリになります")}
          </p>
          <p className="m-0 text-xs text-faint">
            <FileText
              size={11}
              className="me-0.5 inline-block align-[-1.5px]"
            />{" "}
            AGENTS.md / CLAUDE.md {t("を検出すると自動で読み込みます")}
          </p>
          <Row className="gap-2 pt-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                setOpenError(null);
                try {
                  await api.openProjectFolder(selected.id);
                } catch (err) {
                  setOpenError(errorMessage(err));
                }
              }}
            >
              <FolderOpen size={12} /> {t("フォルダを開く")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                setOpenError(null);
                try {
                  await api.openProjectTerminal(selected.id);
                } catch (err) {
                  setOpenError(errorMessage(err));
                }
              }}
            >
              <Terminal size={12} /> {t("ターミナルで開く")}
            </Button>
          </Row>
          {openError && <ErrorBox error={openError} />}
        </Card>

        <Card title={t("検証と整形")}>
          <Field
            label={t("検証コマンド")}
            hint={t(
              "編集後に実行する確認コマンドです。空欄の場合、検証ゲートは無効になります。",
            )}
          >
            <Input
              value={verifyDraft ?? ""}
              placeholder="npm test"
              onChange={(e) => setVerifyDraft(e.target.value)}
            />
          </Field>
          {selected.verifyCandidates.length > 0 && (
            <Row className="flex-wrap gap-1">
              <span className="text-xs text-faint">{t("候補:")}</span>
              {selected.verifyCandidates.map((candidate) => (
                <Button
                  key={candidate}
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setVerifyDraft(candidate);
                    update.mutate({ verifyCommand: candidate });
                  }}
                >
                  {candidate}
                </Button>
              ))}
            </Row>
          )}
          <Field
            label={t("整形コマンド")}
            hint={t(
              "編集が入ったステップの後に自動実行する整形・lintコマンドです。",
            )}
          >
            <Input
              value={formatDraft ?? ""}
              placeholder="cargo fmt"
              onChange={(e) => setFormatDraft(e.target.value)}
            />
          </Field>
          <Row>
            <Button
              variant="primary"
              size="sm"
              disabled={
                (verifyDraft ?? "") === savedVerify &&
                (formatDraft ?? "") === savedFormat
              }
              onClick={() =>
                update.mutate({
                  verifyCommand: verifyDraft ?? "",
                  formatCommand: formatDraft ?? "",
                })
              }
            >
              {t("保存")}
            </Button>
          </Row>
        </Card>

        <Card title={t("指示")}>
          <Textarea
            maxLength={Math.max(0, INSTRUCTIONS_MAX - withNotes(notes).length)}
            value={instructions}
            onChange={(e) =>
              setInstructionsDraft(e.target.value + withNotes(notes))
            }
            placeholder={t("プロジェクトへの指示…")}
          />
          <label className="block text-sm">
            {t("プロジェクトメモ")}
            <Textarea
              value={notes}
              maxLength={Math.max(
                0,
                INSTRUCTIONS_MAX - instructions.length - NOTES_SEPARATOR.length,
              )}
              onChange={(e) =>
                setInstructionsDraft(instructions + withNotes(e.target.value))
              }
            />
          </label>
          <p className="text-xs text-muted">
            {t(
              "保存したメモはこのプロジェクトの指示に追加され、以降の会話でモデルに送信されます。",
            )}
          </p>
          <Row>
            <Button
              variant="primary"
              size="sm"
              disabled={instructionsDraft === selected.instructions}
              onClick={() => update.mutate({ instructions: instructionsDraft })}
            >
              {t("指示を保存")}
            </Button>
            <span className="text-xs text-faint">
              {instructionsDraft.length} / {INSTRUCTIONS_MAX}
            </span>
          </Row>
        </Card>

        <Card title={t("資料")}>
          {selected.sources.length > 0 && (
            <ul className="flex flex-col gap-1">
              {selected.sources.map((item, index) => (
                <li key={index}>
                  <Row>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted">
                      {item.slice(0, 120)}
                    </span>
                    <DeleteIconButton
                      title={t("資料を削除しますか？")}
                      description={item.slice(0, 120)}
                      onDelete={() =>
                        update.mutate({
                          sources: selected.sources.filter(
                            (_, i) => i !== index,
                          ),
                        })
                      }
                    />
                  </Row>
                </li>
              ))}
            </ul>
          )}
          <Textarea
            className="min-h-18"
            maxLength={SOURCE_MAX}
            value={sourceDraft}
            onChange={(e) => setSourceDraft(e.target.value)}
            placeholder={t("資料テキストを貼り付け…")}
          />
          <Row>
            <Button
              size="sm"
              disabled={
                !sourceDraft.trim() ||
                selected.sources.length >= SOURCES_MAX ||
                update.isPending
              }
              onClick={() => {
                update.mutate({
                  sources: [...selected.sources, sourceDraft.trim()],
                });
                setSourceDraft("");
              }}
            >
              <Plus size={12} /> {t("資料を追加")}
            </Button>
            <span className="text-xs text-faint">
              {selected.sources.length} / {SOURCES_MAX}
            </span>
          </Row>
        </Card>

        <Card title={t("紐づくスレッド")} icon={<MessageSquare size={13} />}>
          <Row>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void newChatInProject()}
            >
              <Plus size={12} /> {t("このプロジェクトで新しいスレッド")}
            </Button>
          </Row>
          {chatError && <ErrorBadge error={chatError} />}
          {conversations.isPending ? (
            <ListSkeleton rows={2} label={t("読み込み中…")} />
          ) : conversations.isError ? (
            <ErrorBox error={conversations.error} />
          ) : linked.length === 0 ? (
            <EmptyState compact title={t("スレッドがありません")} />
          ) : (
            <ul className="flex flex-col gap-0.5">
              {linked.map((c) => (
                <li key={c.id}>
                  <ListRow
                    className="h-auto flex-col items-start gap-0.5 py-1.5"
                    onClick={() => {
                      setConversationId(c.id);
                      setView("chat");
                    }}
                  >
                    <span className="w-full truncate text-sm font-medium text-fg">
                      {c.title}
                    </span>
                    <span className="text-xs text-faint">
                      {relativeTime(c.updated_at)}
                    </span>
                  </ListRow>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Row>
          <Button
            size="sm"
            variant="danger"
            disabled={remove.isPending}
            onClick={async () => {
              if (
                await confirm({
                  title: t("プロジェクトを削除しますか？"),
                  description: t("スレッドは残ります。"),
                  confirmLabel: t("削除する"),
                  tone: "danger",
                })
              ) {
                remove.mutate(selected.id);
              }
            }}
          >
            <Trash2 size={12} /> {t("削除")}
          </Button>
          {update.isError && <ErrorBadge error={update.error} />}
          {create.isError && <ErrorBadge error={create.error} />}
          {remove.isError && <ErrorBadge error={remove.error} />}
        </Row>
        {dialog}
      </Page>
    );
  }

  return (
    <Page
      title={t("プロジェクト")}
      sub={t("プロジェクト単位の資料と指示を管理します。")}
    >
      <Card title={t("作成")} icon={<Folder size={13} />}>
        {/* Not wrapped in `Field`: its `<label>` would swallow the picker
            button's accessible name. */}
        <div className="flex flex-col gap-1.5">
          <Label>{t("フォルダ")}</Label>
          <Row>
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted">
              {draftRoot ?? t("未設定")}
            </code>
            <Button size="sm" onClick={() => void pickDraftFolder()}>
              {t("フォルダを選択")}
            </Button>
          </Row>
          <span className="text-xs text-faint">
            {t("このフォルダがエージェントの作業ディレクトリになります")}
          </span>
        </div>
        <Field
          label={t("名前")}
          hint={t("未入力の場合はフォルダ名が使われます")}
        >
          <Input
            maxLength={NAME_MAX}
            placeholder={t("Project 名")}
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              // Match the Create button's guard. Enter used to bypass the
              // pending check, so holding it created the same project twice;
              // it also fired while an IME was committing a Japanese name.
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                draftRoot &&
                !create.isPending
              ) {
                e.preventDefault();
                create.mutate();
              }
            }}
          />
        </Field>
        <Row>
          <Button
            variant="primary"
            disabled={!draftRoot || create.isPending}
            onClick={() => create.mutate()}
          >
            <Folder size={12} /> {t("作成")}
          </Button>
          {create.isError && <ErrorBadge error={create.error} />}
        </Row>
      </Card>

      {projects.isPending ? (
        <ListSkeleton />
      ) : projects.isError ? (
        <ErrorBox error={projects.error} />
      ) : list.length === 0 ? (
        <EmptyState
          icon={<Folder size={22} />}
          title={t("プロジェクト")}
          sub={t("まだありません")}
        />
      ) : (
        <div className="flex flex-col gap-3">
          {list.map((p) => (
            <Card key={p.id}>
              <Row align="between">
                <button
                  type="button"
                  onClick={() => openDetail(p)}
                  className="flex min-w-0 flex-1 items-baseline gap-2 text-start text-sm font-medium text-fg"
                >
                  <span className="truncate">{p.name}</span>
                  {activeProjectId === p.id && (
                    <Badge tone="brand" size="sm">
                      {t("使用中")}
                    </Badge>
                  )}
                  {p.rootPath && (
                    <span className="truncate text-xs font-normal text-faint">
                      {p.rootPath}
                    </span>
                  )}
                </button>
                <Row className="flex-nowrap gap-2">
                  <span className="text-xs text-faint">
                    {relativeTime(p.updated_at)}
                  </span>
                  <DeleteIconButton
                    title={t("プロジェクトを削除しますか？")}
                    description={t("スレッドは残ります。")}
                    onDelete={() => remove.mutate(p.id)}
                  />
                </Row>
              </Row>
              {p.instructions && (
                <p className="m-0 whitespace-pre-wrap text-xs text-muted">
                  {p.instructions}
                </p>
              )}
            </Card>
          ))}
        </div>
      )}
      {/* The backend refuses to delete a project that still has a running
          conversation and returns a useful reason. Without this the confirm
          dialog just closed and the card stayed put, which looked like a
          dead button. */}
      {remove.isError && <ErrorBox error={remove.error} />}
      {dialog}
    </Page>
  );
}

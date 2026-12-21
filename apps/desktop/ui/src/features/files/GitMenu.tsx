/// Branch / history / push / pull-request menu for the Changes header.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  Download,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  Plus,
  RefreshCw,
  Upload,
} from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { useToasts } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function GitMenu({ root }: { root: string }) {
  const [open, setOpen] = useState(false);
  const [branchDialog, setBranchDialog] = useState<"create" | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const queryClient = useQueryClient();
  const pushToast = useToasts((s) => s.push);

  const branches = useQuery({
    queryKey: ["git_branches", root],
    queryFn: () => api.gitBranches(root),
    enabled: !!root,
    staleTime: 5_000,
  });
  const log = useQuery({
    queryKey: ["git_log", root],
    queryFn: () => api.gitLog(root, 20),
    enabled: !!root && (open || historyOpen),
    staleTime: 5_000,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["git_status"] });
    void queryClient.invalidateQueries({ queryKey: ["git_branches", root] });
    void queryClient.invalidateQueries({ queryKey: ["git_log", root] });
    void queryClient.invalidateQueries({ queryKey: ["git_diff"] });
  };

  const invalidateWorkspaceFiles = () => {
    for (const queryKey of [
      ["dir", root],
      ["workspace_files", root],
      ["workspace_content_search", root],
      ["workspace_file", root],
      ["workspace_diagnostics", root],
    ]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  };

  const refreshFiles = () => {
    refresh();
    invalidateWorkspaceFiles();
  };

  const checkout = useMutation({
    mutationFn: (branch: string) => api.gitCheckoutBranch(root, branch),
    onSuccess: (_, branch) => {
      pushToast({
        message: tf("ブランチを切り替えました: {branch}", { branch }),
      });
      setOpen(false);
      refreshFiles();
    },
  });

  const checkoutRemote = useMutation({
    mutationFn: (remoteBranch: string) =>
      api.gitCheckoutRemoteBranch(root, remoteBranch),
    onSuccess: (_, remoteBranch) => {
      pushToast({
        message: tf("リモートブランチをチェックアウトしました: {branch}", {
          branch: remoteBranch,
        }),
      });
      setOpen(false);
      refreshFiles();
    },
  });

  const createBranch = useMutation({
    mutationFn: () => api.gitCreateBranch(root, newBranch.trim()),
    onSuccess: (branch) => {
      pushToast({
        message: tf("ブランチを作成しました: {branch}", { branch }),
      });
      setBranchDialog(null);
      setNewBranch("");
      refresh();
    },
  });

  const push = useMutation({
    mutationFn: () => api.gitPush(root),
    onSuccess: () => {
      pushToast({ message: t("プッシュしました") });
      setOpen(false);
    },
  });

  const fetchRemote = useMutation({
    mutationFn: () => api.gitFetch(root),
    onSuccess: () => {
      pushToast({ message: t("フェッチしました") });
      refresh();
    },
  });

  const pull = useMutation({
    mutationFn: () => api.gitPull(root),
    onSuccess: () => {
      pushToast({ message: t("プルしました") });
      refreshFiles();
    },
  });

  const stashPush = useMutation({
    mutationFn: () => api.gitStashPush(root),
    onSuccess: () => {
      pushToast({ message: t("変更を退避しました") });
      refreshFiles();
    },
  });

  const stashPop = useMutation({
    mutationFn: () => api.gitStashPop(root),
    onSuccess: () => {
      pushToast({ message: t("退避した変更を戻しました") });
      refreshFiles();
    },
  });

  const createPr = useMutation({
    mutationFn: () =>
      api.gitCreatePr({
        rootPath: root,
        title: prTitle.trim(),
        body: prBody,
        ...(prBase ? { base: prBase } : {}),
      }),
    onSuccess: (url) => {
      pushToast({
        message: url
          ? tf("PR を作成しました: {url}", { url })
          : t("PR を作成しました"),
        ...(url
          ? {
              action: {
                label: t("PR を開く"),
                onClick: () => {
                  void api.openExternal(url).catch(() => undefined);
                },
              },
            }
          : {}),
      });
      setPrOpen(false);
      setPrTitle("");
      setPrBody("");
      setPrBase("");
    },
  });

  // Suggest a PR title from the current branch name.
  const current = branches.data?.current ?? null;
  const suggestedTitle = current
    ? current.replace(/[-_/]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
    : "";

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            size="xs"
            variant="ghost"
            className="shrink-0 gap-1"
            title={t("ブランチと履歴")}
            aria-label={t("ブランチと履歴")}
          >
            <GitBranch size={12} />
            {current && (
              <span className="max-w-24 truncate font-mono">{current}</span>
            )}
            <ChevronDown size={11} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-64 max-w-80">
          <DropdownMenuLabel>{t("ブランチ")}</DropdownMenuLabel>
          <div className="stable-scroll flex max-h-64 flex-col overflow-y-auto">
            {(branches.data?.branches ?? []).map((branch) => (
              <DropdownMenuItem
                key={branch}
                disabled={checkout.isPending}
                onSelect={(event) => {
                  event.preventDefault();
                  if (branch !== current) checkout.mutate(branch);
                }}
              >
                <GitBranch size={12} className="text-faint" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">
                  {branch}
                </span>
                {branch === current && (
                  <Badge size="sm" tone="neutral">
                    {t("現在")}
                  </Badge>
                )}
              </DropdownMenuItem>
            ))}
            {(branches.data?.remotes ?? []).length > 0 && (
              <DropdownMenuLabel>{t("リモートブランチ")}</DropdownMenuLabel>
            )}
            {(branches.data?.remotes ?? []).map((remote) => (
              <DropdownMenuItem
                key={remote}
                disabled={checkoutRemote.isPending}
                onSelect={(event) => {
                  event.preventDefault();
                  checkoutRemote.mutate(remote);
                }}
              >
                <Download size={12} className="text-faint" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">
                  {remote}
                </span>
              </DropdownMenuItem>
            ))}
          </div>
          <DropdownMenuItem
            onSelect={(event) => {
              event.preventDefault();
              setOpen(false);
              setNewBranch("");
              createBranch.reset();
              setBranchDialog("create");
            }}
          >
            <Plus size={12} className="text-faint" />
            {t("新しいブランチを作成")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={fetchRemote.isPending || pull.isPending}
            onSelect={(event) => {
              event.preventDefault();
              fetchRemote.mutate();
            }}
          >
            <RefreshCw size={12} className="text-faint" />
            {fetchRemote.isPending ? t("フェッチ中…") : t("フェッチ")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={pull.isPending || fetchRemote.isPending}
            onSelect={(event) => {
              event.preventDefault();
              pull.mutate();
            }}
          >
            <Download size={12} className="text-faint" />
            {pull.isPending ? t("プル中…") : t("プル（fast-forward のみ）")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={stashPush.isPending}
            onSelect={(event) => {
              event.preventDefault();
              stashPush.mutate();
            }}
          >
            <Archive size={12} className="text-faint" />
            {stashPush.isPending ? t("退避中…") : t("変更を退避 (stash)")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={stashPop.isPending}
            onSelect={(event) => {
              event.preventDefault();
              stashPop.mutate();
            }}
          >
            <ArchiveRestore size={12} className="text-faint" />
            {stashPop.isPending ? t("復元中…") : t("退避を戻す (stash pop)")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={(event) => {
              event.preventDefault();
              setOpen(false);
              setHistoryOpen(true);
            }}
          >
            <History size={12} className="text-faint" />
            {t("最近のコミット")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={push.isPending}
            onSelect={(event) => {
              event.preventDefault();
              push.mutate();
            }}
          >
            <Upload size={12} className="text-faint" />
            {push.isPending ? t("プッシュ中…") : t("プッシュ")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={(event) => {
              event.preventDefault();
              setOpen(false);
              createPr.reset();
              setPrTitle(suggestedTitle);
              setPrBody("");
              setPrBase("");
              setPrOpen(true);
            }}
          >
            <GitPullRequest size={12} className="text-faint" />
            {t("プルリクエストを作成")}
          </DropdownMenuItem>
          {(checkout.error ||
            checkoutRemote.error ||
            push.error ||
            fetchRemote.error ||
            pull.error ||
            stashPush.error ||
            stashPop.error) && (
            <p className="m-0 px-2 py-1 text-2xs break-words text-danger">
              {errorMessage(
                checkout.error ??
                  checkoutRemote.error ??
                  push.error ??
                  fetchRemote.error ??
                  pull.error ??
                  stashPush.error ??
                  stashPop.error,
              )}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog
        open={branchDialog === "create"}
        onOpenChange={(next) => {
          if (!createBranch.isPending) setBranchDialog(next ? "create" : null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("新しいブランチを作成")}</DialogTitle>
            <DialogDescription>
              {t("現在のHEADから新しいブランチを作成して切り替えます。")}
            </DialogDescription>
          </DialogHeader>
          <input
            value={newBranch}
            onChange={(e) => setNewBranch(e.target.value)}
            placeholder="feature/my-change"
            aria-label={t("ブランチ名")}
            className="h-8 w-full rounded-md border border-line bg-surface px-2 font-mono text-xs text-fg outline-none focus:border-focus"
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
          />
          {createBranch.isError && (
            <p className="m-0 text-xs break-words text-danger">
              {errorMessage(createBranch.error)}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setBranchDialog(null)}
              disabled={createBranch.isPending}
            >
              {t("キャンセル")}
            </Button>
            <Button
              size="sm"
              disabled={!newBranch.trim() || createBranch.isPending}
              onClick={() => createBranch.mutate()}
            >
              {t("作成")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <History size={15} className="text-faint" />
              {t("最近のコミット")}
            </DialogTitle>
            <DialogDescription>
              {t("現在のブランチの直近20件です。")}
            </DialogDescription>
          </DialogHeader>
          <div className="stable-scroll flex max-h-80 flex-col gap-1 overflow-y-auto">
            {log.isPending ? (
              <p className="m-0 text-xs text-muted">{t("読み込み中…")}</p>
            ) : log.isError ? (
              <p className="m-0 text-xs text-danger">
                {errorMessage(log.error)}
              </p>
            ) : (log.data ?? []).length === 0 ? (
              <p className="m-0 text-xs text-muted">
                {t("コミットはまだありません")}
              </p>
            ) : (
              (log.data ?? []).map((commit) => (
                <div
                  key={commit.hash}
                  className="flex items-start gap-2 rounded-md border border-line px-2 py-1.5"
                >
                  <GitCommitHorizontal
                    size={12}
                    className="mt-0.5 shrink-0 text-faint"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p
                      className="m-0 truncate text-xs text-fg"
                      title={commit.subject}
                    >
                      {commit.subject}
                    </p>
                    <p className="m-0 truncate text-2xs text-faint">
                      <span className="font-mono">{commit.short_hash}</span>
                      {" · "}
                      {commit.author}
                      {" · "}
                      {commit.date.slice(0, 10)}
                    </p>
                  </div>
                </div>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={prOpen}
        onOpenChange={(next) => {
          if (!createPr.isPending) setPrOpen(next);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <GitPullRequest size={15} className="text-faint" />
              {t("プルリクエストを作成")}
            </DialogTitle>
            <DialogDescription>
              {t(
                "GitHub CLI (gh) で現在のブランチのPRを作成します。先にプッシュしてください。",
              )}
            </DialogDescription>
          </DialogHeader>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted">
              {t("タイトル")}
            </span>
            <input
              value={prTitle}
              onChange={(e) => setPrTitle(e.target.value)}
              aria-label={t("タイトル")}
              className="h-8 w-full rounded-md border border-line bg-surface px-2 text-xs text-fg outline-none focus:border-focus"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted">
              {t("ベースブランチ")}
            </span>
            <select
              value={prBase}
              onChange={(e) => setPrBase(e.target.value)}
              aria-label={t("ベースブランチ")}
              className="h-8 w-full rounded-md border border-line bg-surface px-2 text-xs text-fg outline-none focus:border-focus"
            >
              <option value="">{t("リポジトリの既定")}</option>
              {(branches.data?.branches ?? [])
                .filter((branch) => branch !== current)
                .map((branch) => (
                  <option key={branch} value={branch}>
                    {branch}
                  </option>
                ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted">{t("本文")}</span>
            <Textarea
              value={prBody}
              onChange={(e) => setPrBody(e.target.value)}
              rows={6}
              aria-label={t("本文")}
              placeholder={t("変更内容の説明…")}
            />
          </label>
          {createPr.isError && (
            <p className="m-0 text-xs break-words text-danger">
              {errorMessage(createPr.error)}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPrOpen(false)}
              disabled={createPr.isPending}
            >
              {t("キャンセル")}
            </Button>
            <Button
              size="sm"
              disabled={!prTitle.trim() || createPr.isPending}
              onClick={() => createPr.mutate()}
            >
              {createPr.isPending ? t("作成中…") : t("作成")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

import { useMemo, useState } from "react";
import { useUi } from "@/lib/ui";
import { t, tf } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { api } from "@/lib/api";
import type { ProviderView } from "@/lib/types";
import type { ComposerState } from "./useComposerState";

// A selection is stored in the editable draft so the text the user sees is
// exactly the snapshot that will be sent, including after a thread switch.
export function DraftReview({
  state,
  root,
  provider,
  model,
}: {
  state: ComposerState;
  root: string | null;
  provider?: ProviderView;
  model: string;
}) {
  const open = useUi((s) => s.openFilePreview);
  const { draft, onDraftChange } = state;
  const matches = useMemo(
    () =>
      Array.from(
        draft.matchAll(
          /^\[code (.+?):(\d+)-(\d+)\]\n([\s\S]*?)\n\[\/code\]|(?:^|(?<=\s))@file:([^\s]+)/gm,
        ),
      ),
    [draft],
  );
  const [compare, setCompare] = useState<{
    source: string;
    path: string;
    text: string;
    at: number;
  } | null>(null);
  const [error, setError] = useState(false);
  const lines = useMemo(() => draft.split("\n"), [draft]);
  const [expand, setExpand] = useState(false);
  if (!draft && !state.attachments.length) return null;
  let host = "";
  try {
    if (provider?.base_url) host = new URL(provider.base_url).host;
  } catch {
    host = "";
  }
  return (
    <details className="max-h-[35vh] overflow-auto border-b border-line px-3 py-1 text-xs text-muted">
      <summary className="cursor-pointer">
        {t("送信内容を確認")} · {model} ·{" "}
        {tf("{count}行", { count: lines.length })}
      </summary>
      <p>
        {provider?.label ?? t("送信先は実行時に決定します")} {host}
      </p>
      {state.attachments.map((a, i) => (
        <div key={i}>
          {a.filename} · {a.mime_type}
          <Button size="sm" onClick={() => state.removeAttachment(i)}>
            {t("外す")}
          </Button>
        </div>
      ))}
      {matches.map((m) => {
        const path = m[1] || m[5],
          line = Number(m[2] || 1),
          at = m.index!;
        const replace = (next: string) =>
          onDraftChange(
            draft.slice(0, at) + next + draft.slice(at + m[0].length),
          );
        return (
          <div key={at} className="flex flex-wrap items-center gap-1">
            <Button size="sm" onClick={() => open(path, line)}>
              {path}
              {m[1] && " L" + line + "–" + m[3]}
            </Button>
            <Button size="sm" onClick={() => replace("")}>
              {t("外す")}
            </Button>
            {root && m[1] && (
              <Button
                size="sm"
                onClick={async () => {
                  setError(false);
                  setCompare(null);
                  try {
                    const file = await api.readWorkspaceFile(root, path);
                    if (file.is_binary || file.truncated) throw new Error();
                    const text = file.content
                      .split(/\r?\n/)
                      .slice(line - 1, Number(m[3]))
                      .join("\n");
                    setCompare({ source: draft, path, text, at });
                  } catch {
                    setError(true);
                  }
                }}
              >
                {t("最新版と比較")}
              </Button>
            )}
            {compare?.source === draft &&
              compare.path === path &&
              compare.at === at && (
                <div className="w-full">
                  {compare.text === m[4] ? (
                    t("変更はありません")
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-1">
                        <pre className="overflow-auto">{m[4]}</pre>
                        <pre className="overflow-auto">{compare.text}</pre>
                      </div>
                      <Button
                        size="sm"
                        onClick={() =>
                          replace(
                            "[code " +
                              path +
                              ":" +
                              line +
                              "-" +
                              m[3] +
                              "]\n" +
                              compare.text +
                              "\n[/code]",
                          )
                        }
                      >
                        {t("最新版に置換")}
                      </Button>
                    </>
                  )}
                </div>
              )}
          </div>
        );
      })}
      {error && <p role="alert">{t("ファイルを比較できませんでした")}</p>}
      {lines.length > 12 && !expand ? (
        <pre className="overflow-auto">
          {lines.slice(0, 3).join("\n") + "\n…\n" + lines.slice(-3).join("\n")}
        </pre>
      ) : (
        <Textarea
          rows={5}
          aria-label={t("送信内容を編集")}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
        />
      )}
      {lines.length > 12 && (
        <Button size="sm" onClick={() => setExpand(!expand)}>
          {expand ? t("折りたたむ") : t("送信内容を編集")}
        </Button>
      )}
    </details>
  );
}

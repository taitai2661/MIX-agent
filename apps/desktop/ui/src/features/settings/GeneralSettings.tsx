import { useState, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Brain,
  Clock3,
  Compass,
  Download,
  Keyboard,
  Lock,
  ServerCog,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { api } from "@/lib/api";
import { ErrorBadge } from "@/components/shared";
import { getLanguage, t, tf, useLanguage } from "@/lib/i18n";
import { modKey } from "@/lib/platform";
import { useUi } from "@/lib/ui";
import { useOnboardingGate } from "@/features/onboarding/useOnboardingGate";
import { Card, Field, Row, Section } from "@/components/layout";
import { ToggleRow } from "@/components/common";
import { Input, Select, Textarea } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { useConfirm } from "@/components/ui/dialog";
import { Segmented, SegmentedOption } from "@/components/ui/segmented";
import { ModelPicker } from "@/features/chat/ModelPicker";
import { useModels, useProviders } from "@/lib/queries";
import { useSettingsForm } from "@/lib/settings";
import { clearPromptHistory, promptHistoryCount } from "@/lib/promptHistory";
import { clearComposerDrafts, countComposerDrafts } from "@/lib/drafts";
import { clearFileDrafts, countFileDrafts } from "@/lib/fileDrafts";
import { NetworkSettings } from "./NetworkSettings";

// New, id-keyed copy for the memory-pack controls. `t()` keys are Japanese
// literals; keeping these here avoids a second dictionary edit while still
// translating both languages (the pattern `lib/i18n.ts` recommends for new
// features that are not yet in the shared table).
const PACK_COPY = {
  saveTitle: { ja: "メモリパックの保存先", en: "Save memory pack" },
  saveCanceled: {
    ja: "保存先が選択されなかったため、エクスポートを中止しました。",
    en: "Export canceled: no destination was selected.",
  },
  exported: {
    ja: "{items} 件のメモリと {links} 件のリンクをエクスポートしました。",
    en: "Exported {items} memories and {links} links.",
  },
  truncated: {
    ja: "メモリが上限を超えているため、一部のみエクスポートしました。",
    en: "Only part of the store was exported: the pack item limit was reached.",
  },
  openTitle: { ja: "読み込むメモリパックを選択", en: "Choose a memory pack" },
  openCanceled: {
    ja: "ファイルが選択されなかったため、読み込みを中止しました。",
    en: "Import canceled: no file was selected.",
  },
  preview: {
    ja: "dry run: 新規 {created} 件 / 既存を強化 {reinforced} 件 / リンク {links} 件。書き込みは行われていません。",
    en: "Dry run: {created} new / {reinforced} reinforced / {links} links. Nothing was written.",
  },
  description: {
    ja: "Memory を共有パック（JSON）としてエクスポートしたり、読み込んだりできます。読み込みはまず dry run で内容を確認します。",
    en: "Export your memories as a shareable JSON pack, or preview one before importing it.",
  },
  exportButton: { ja: "メモリパックを書き出す", en: "Export memory pack" },
  importButton: {
    ja: "メモリパックを読み込む（dry run）",
    en: "Import memory pack (dry run)",
  },
} as const;

function packText(
  key: keyof typeof PACK_COPY,
  params?: Record<string, string | number>,
): string {
  let out: string = PACK_COPY[key][getLanguage()];
  for (const [name, value] of Object.entries(params ?? {})) {
    out = out.split(`{${name}}`).join(String(value));
  }
  return out;
}

export function GeneralSettings() {
  // Subscribe so the pack copy repaints when the display language changes.
  useLanguage();
  const { data, patch } = useSettingsForm();
  const onboarding = useOnboardingGate();
  const models = useModels();
  const providers = useProviders();
  const composition = useRef({ busy: false, end: 0 });
  const [trial, setTrial] = useState(false);
  const sendShortcut = useUi((s) => s.sendShortcut);
  const setSendShortcut = useUi((s) => s.setSendShortcut);
  const { confirm, dialog } = useConfirm();
  const monthlySpend = useQuery({
    queryKey: ["monthly-spend"],
    queryFn: api.getMonthlySpend,
    refetchInterval: 60_000,
  });
  const [historyCount, setHistoryCount] = useState(() => promptHistoryCount());
  const [draftCount, setDraftCount] = useState(
    () => countComposerDrafts() + countFileDrafts(),
  );
  const queryClient = useQueryClient();
  // The OS is the source of truth for autostart (a user may have deleted the
  // launch agent by hand), so read it back instead of storing a second copy in
  // app_settings that could disagree.
  const autostart = useQuery({
    queryKey: ["autostart"],
    queryFn: api.getAutostart,
    staleTime: Infinity,
  });
  const sandbox = useQuery({
    queryKey: ["sandbox_status"],
    queryFn: api.getSandboxStatus,
    staleTime: Infinity,
  });
  const autostartMutation = useMutation({
    mutationFn: api.setAutostart,
    onSuccess: (value) => queryClient.setQueryData(["autostart"], value),
  });
  const modifierSendLabel = tf("{shortcut}+Enter で送信 (Enter で改行)", {
    shortcut: modKey(),
  });
  // B10: the pack controls keep their own notice instead of a toast, so the
  // dry-run warnings (lifecycle demotion, skipped links) stay on screen until
  // the user acts on them.
  const [packNotice, setPackNotice] = useState<{
    tone: "info" | "warning" | "danger";
    text: string;
  } | null>(null);
  const [packBusy, setPackBusy] = useState(false);

  const exportMemoryPack = async () => {
    setPackBusy(true);
    try {
      const pack = await api.exportMemoryPack();
      const path = await api.pickSaveFile({
        title: packText("saveTitle"),
        defaultName: "memory-pack.json",
        filters: [{ name: "Memory pack", extensions: ["json"] }],
      });
      if (!path) {
        setPackNotice({ tone: "info", text: packText("saveCanceled") });
        return;
      }
      await api.saveTextFile(path, pack.json);
      setPackNotice({
        tone: "info",
        text:
          packText("exported", { items: pack.items, links: pack.links }) +
          (pack.truncated ? ` ${packText("truncated")}` : ""),
      });
    } catch (err) {
      setPackNotice({ tone: "danger", text: String(err) });
    } finally {
      setPackBusy(false);
    }
  };

  const importMemoryPack = async () => {
    setPackBusy(true);
    try {
      const paths = await api.pickOpenFile({
        title: packText("openTitle"),
        filters: [
          { name: "Memory pack", extensions: ["json", "memory-pack.json"] },
        ],
        multiple: false,
      });
      const path = paths[0];
      if (!path) {
        setPackNotice({ tone: "info", text: packText("openCanceled") });
        return;
      }
      // Preview only: writing requires a second, explicit decision.
      const view = await api.importMemoryPack({
        path,
        trust: false,
        dry_run: true,
      });
      const lines = [
        packText("preview", {
          created: view.report.created,
          reinforced: view.report.reinforced,
          links: view.report.links_restored,
        }),
        ...view.warnings,
      ];
      setPackNotice({ tone: "warning", text: lines.join("\n") });
    } catch (err) {
      setPackNotice({ tone: "danger", text: String(err) });
    } finally {
      setPackBusy(false);
    }
  };

  const clearHistory = async () => {
    if (historyCount === 0) return;
    if (
      await confirm({
        title: t("プロンプト履歴を消去しますか？"),
        description: t(
          "入力欄で矢印キーを押したときに出る、過去の入力履歴を削除します。スレッドそのものは削除されません。",
        ),
        confirmLabel: t("消去"),
        tone: "danger",
      })
    ) {
      clearPromptHistory();
      setHistoryCount(0);
    }
  };

  const clearDrafts = async () => {
    if (draftCount === 0) return;
    if (
      await confirm({
        title: t("下書きを消去しますか？"),
        description: t(
          "まだ送信していない入力内容や、保存していないエディタの変更をすべて削除します。元に戻せません。",
        ),
        confirmLabel: t("消去"),
        tone: "danger",
      })
    ) {
      clearComposerDrafts();
      clearFileDrafts();
      setDraftCount(0);
    }
  };

  return (
    <Section>
      <Card title={t("セットアップガイド")} icon={<Compass size={13} />}>
        <Row align="between">
          <p className="m-0 max-w-md text-xs text-muted">
            {t(
              "モデル提供元の追加方法と、作業フォルダの選び方を確認できます。",
            )}
          </p>
          <Button size="sm" onClick={onboarding.reopen}>
            <Compass size={12} /> {t("もう一度見る")}
          </Button>
        </Row>
      </Card>

      <Card title={t("初期設定")} icon={<Zap size={13} />}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label={t("モデル")}
            hint={t("新しいスレッドで既定で使うモデル")}
          >
            <ModelPicker
              models={models.data ?? []}
              value={data.default_model_id ?? ""}
              onChange={(id) => patch({ default_model_id: id })}
              providers={providers.data ?? []}
              pending={models.isPending}
              className="w-full max-w-none"
            />
          </Field>
          <Field label={t("モード")}>
            <Select
              value={data.default_mode ?? "chat"}
              onChange={(e) => patch({ default_mode: e.target.value })}
            >
              <option value="chat">{t("チャット")}</option>
              <option value="thinking">{t("思考")}</option>
              <option value="agent">{t("自動実行")}</option>
            </Select>
          </Field>
        </div>
      </Card>

      <Card title={t("検証と整形の既定値")} icon={<ServerCog size={13} />}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label={t("検証コマンド")}
            hint={t(
              "プロジェクト固有の指定がないときに使う確認コマンドです。空欄なら検証ゲートは無効です。",
            )}
          >
            <Input
              value={data.verify_command ?? ""}
              placeholder="npm test"
              onChange={(e) =>
                patch({ verify_command: e.target.value || null })
              }
            />
          </Field>
          <Field
            label={t("整形コマンド")}
            hint={t("編集後に自動実行する整形・lintコマンドです。")}
          >
            <Input
              value={data.format_command ?? ""}
              placeholder="cargo fmt"
              onChange={(e) =>
                patch({ format_command: e.target.value || null })
              }
            />
          </Field>
        </div>
      </Card>

      <Card title={t("バックグラウンド実行")} icon={<Clock3 size={13} />}>
        <ToggleRow
          label={t("ログイン時に起動")}
          hint={t(
            "OS のログイン時に MIX-agent をトレイ常駐で起動します。スケジュールをアプリ未起動のまま実行するために必要です。",
          )}
          checked={autostart.data ?? false}
          disabled={autostart.isPending || autostartMutation.isPending}
          onChange={(next) => autostartMutation.mutate(next)}
        />
        {autostartMutation.isError && (
          <ErrorBadge error={autostartMutation.error} />
        )}
        <p className="m-0 text-xs text-muted">
          {t(
            "ウィンドウを閉じてもトレイに残り、スケジュールと実行中のRunは継続します。完全に終了するにはトレイメニューの「Quit」を使います。",
          )}
        </p>
        <Field
          label={t("承認待ちの保持時間（分）")}
          hint={t(
            "エージェントが承認を待つ時間です。この時間を過ぎると自動的に拒否されます。離席することが多い場合は長めにしてください（1〜10080分）。",
          )}
        >
          <Input
            type="number"
            min={1}
            max={10080}
            value={data.approval_ttl_minutes}
            onChange={(e) =>
              patch({
                approval_ttl_minutes: Math.min(
                  10080,
                  Math.max(1, Number(e.target.value) || 1),
                ),
              })
            }
          />
        </Field>
      </Card>

      <Card title={t("ターミナルのサンドボックス")} icon={<Lock size={13} />}>
        <ToggleRow
          label={t("シェルをサンドボックス内で実行")}
          hint={
            sandbox.data?.platform === "linux"
              ? t(
                  "bubblewrap (bwrap) を使い、ワークスペースとビルドキャッシュ以外への書き込みを拒否します。次に起動するシェルから適用されます。",
                )
              : sandbox.data?.platform === "windows"
                ? t(
                    "Job Object でシェルとその子プロセスを束ね、プロセス数の上限とアプリ終了時の一括停止を強制します。ワークスペース外への明示的な書き込みはコマンド文字列で検出して拒否しますが、OSレベルではファイル書き込みを隔離できません。実行時に組み立てるパスはすり抜けるため、完全な隔離には別ユーザー実行や WSL2 / Docker の利用が必要です。",
                  )
                : t(
                    "macOS では sandbox-exec を使い、ワークスペースと一時ディレクトリ以外への書き込みを拒否します。次に起動するシェルから適用されます。",
                  )
          }
          checked={data.sandbox_terminal}
          onChange={(next) =>
            patch({
              sandbox_terminal: next,
              // The network profile only means anything with the sandbox on;
              // turning the parent off clears it in the same save.
              ...(next
                ? {}
                : {
                    sandbox_terminal_network: false,
                    sandbox_terminal_strict: false,
                  }),
            })
          }
          disabled={!sandbox.data?.available}
        />
        <ToggleRow
          label={t("編集を適用前に承認する（差分レビュー）")}
          hint={t(
            "ONにすると、エージェントのファイル編集（edit / files の書き込み・削除）とターミナル実行は毎回承認を求めてから実行されます。OFFでは即時適用され、Run単位でロールバックできます（MCP ツールは各接続の承認ルールに従います）。",
          )}
          checked={data.review_edits}
          onChange={(next) => patch({ review_edits: next })}
        />
        <ToggleRow
          label={t("シェルからのネットワーク通信も拒否")}
          hint={t(
            "パッケージ導入やテストが通らなくなるため既定はOFFです。信頼できないコードを動かすときだけ有効にしてください。",
          )}
          checked={data.sandbox_terminal_network}
          onChange={(next) => patch({ sandbox_terminal_network: next })}
          disabled={
            !sandbox.data?.available ||
            !sandbox.data?.network_supported ||
            !data.sandbox_terminal
          }
        />
        <ToggleRow
          label={t("厳格サンドボックス（資格情報の読み取りも拒否）")}
          hint={t(
            "macOS では .ssh / .aws / .env などの読み取りとネットワークを追加で拒否します。信頼できないコードを動かすときに使ってください。",
          )}
          checked={data.sandbox_terminal_strict}
          onChange={(next) => patch({ sandbox_terminal_strict: next })}
          disabled={!sandbox.data?.available || !data.sandbox_terminal}
        />
        {sandbox.data && !sandbox.data.available && (
          <p className="m-0 text-xs text-danger">
            {sandbox.data.reason ??
              t("この環境ではサンドボックスを利用できません。")}
          </p>
        )}
        {sandbox.data?.warning && (
          <p className="m-0 text-xs text-warning" role="status">
            {sandbox.data.warning}
          </p>
        )}
      </Card>

      <Card title={t("コスト管理")} icon={<Zap size={13} />}>
        <Field
          label={t("月次予算 (USD)")}
          hint={t(
            "この額に達するとクラウドモデルの新しい実行を開始しません（0 または空欄で無効）。ローカルモデルは対象外です。",
          )}
        >
          <Input
            type="number"
            min={0}
            step={0.01}
            placeholder={t("無制限")}
            value={data.monthly_budget_usd ?? ""}
            onChange={(e) =>
              patch({
                monthly_budget_usd:
                  e.target.value === "" ? null : Number(e.target.value),
              })
            }
          />
        </Field>
        <p className="m-0 text-xs text-muted">
          {tf("今月の推定使用額: ${amount}", {
            amount: (monthlySpend.data ?? 0).toFixed(2),
          })}
        </p>
      </Card>

      <Card title={t("メッセージ送信キー")} icon={<Keyboard size={13} />}>
        <div className="flex flex-col gap-2">
          <p className="m-0 text-xs text-muted">
            {t("チャット入力欄でのメッセージ送信ショートカットを設定します。")}
          </p>
          <Segmented aria-label={t("メッセージ送信キー")} className="w-full">
            <SegmentedOption
              value="enter"
              label={t("Enter で送信 (Shift+Enter で改行)")}
              selected={sendShortcut === "enter"}
              onSelect={() => setSendShortcut("enter")}
            >
              {t("Enter で送信 (Shift+Enter で改行)")}
            </SegmentedOption>
            <SegmentedOption
              value="modifier"
              label={modifierSendLabel}
              selected={sendShortcut === "modifier"}
              onSelect={() => setSendShortcut("modifier")}
            >
              {modifierSendLabel}
            </SegmentedOption>
          </Segmented>
          <Textarea
            rows={2}
            aria-label={t("送信キーの試し打ち")}
            placeholder={t("送信キーの試し打ち")}
            onChange={() => setTrial(false)}
            onCompositionStart={() => {
              composition.current.busy = true;
            }}
            onCompositionEnd={() => {
              composition.current = { busy: false, end: Date.now() };
            }}
            onKeyDown={(e) => {
              if (
                e.key !== "Enter" ||
                e.nativeEvent.isComposing ||
                composition.current.busy ||
                e.keyCode === 229 ||
                Date.now() - composition.current.end < 60
              )
                return;
              if (
                e.ctrlKey ||
                e.metaKey ||
                (sendShortcut === "enter" && !e.shiftKey)
              ) {
                e.preventDefault();
                setTrial(true);
              }
            }}
          />
          <p role="status" className="text-xs text-muted">
            {trial
              ? t("送信キーを検出しました。実際には送信されません。")
              : t("入力内容は保存・送信されません。")}
          </p>
        </div>
      </Card>

      <Card title={t("Auto ルーティング")} icon={<Compass size={13} />}>
        <Field
          label={t("優先度")}
          hint={t(
            "Auto がモデルを選ぶときの基準です。速度は実測 TTFT と tokens/s が貯まってから効きます。",
          )}
        >
          <Select
            value={data.auto_priority}
            onChange={(e) =>
              patch({
                auto_priority: e.target.value as
                  | "balanced"
                  | "speed"
                  | "quality"
                  | "cost",
              })
            }
          >
            <option value="balanced">{t("バランス（推奨）")}</option>
            <option value="speed">{t("速度を優先")}</option>
            <option value="quality">{t("品質を優先")}</option>
            <option value="cost">{t("コストを優先")}</option>
          </Select>
        </Field>
        <Field
          label={t("フォールバック")}
          hint={t(
            "最初の応答前に失敗した場合、別の Auto 候補で再試行します。応答が始まった後は再試行しません。",
          )}
        >
          <Select
            value={String(data.auto_fallback_attempts)}
            onChange={(e) =>
              patch({
                auto_fallback_attempts: Number(e.target.value) as 0 | 1 | 2,
              })
            }
          >
            <option value="0">{t("なし")}</option>
            <option value="1">{t("1回（推奨）")}</option>
            <option value="2">{t("2回")}</option>
          </Select>
        </Field>
      </Card>

      <Card title={t("ローカルランタイム")} icon={<ServerCog size={13} />}>
        <ToggleRow
          label={t("起動時にローカルランタイムを検出")}
          hint={t(
            "アプリ起動後にループバックを走査し、設定済みの Ollama / LM Studio を見つけます。",
          )}
          checked={data.local_scan_on_start}
          onChange={(local_scan_on_start) => patch({ local_scan_on_start })}
        />
        <ToggleRow
          label={t("起動時にローカルランタイムを自動起動")}
          hint={t(
            "設定済みのローカルプロバイダーが停止していれば、アプリから起動します。プロバイダー単位で無効化できます。",
          )}
          checked={data.local_auto_start}
          onChange={(local_auto_start) => patch({ local_auto_start })}
        />
        <ToggleRow
          label={t("終了時にアプリ起動のランタイムを停止")}
          hint={t(
            "外部で起動したランタイムは停止しません。バックグラウンドで維持したい場合はオフにしてください。",
          )}
          checked={data.local_stop_on_exit}
          onChange={(local_stop_on_exit) => patch({ local_stop_on_exit })}
        />
        <ToggleRow
          label={t("Auto でローカルモデルを優先")}
          hint={t(
            "能力・コンテキスト条件を満たすローカルモデルにスコア上の小さなボーナスを与えます。",
          )}
          checked={data.local_prefer}
          onChange={(local_prefer) => patch({ local_prefer })}
        />
        <Field
          label={t("Ollama の keep_alive")}
          hint={t(
            "Ollama に送る keep_alive（例: 5m, 30m, -1）。ロード時とローカルスレッドの両方に使います。",
          )}
        >
          <Input
            placeholder="5m"
            value={data.local_keep_alive ?? ""}
            onChange={(event) =>
              patch({ local_keep_alive: event.target.value || null })
            }
          />
        </Field>
        <Field
          label={t("ローカルモデルのコンテキスト上限")}
          hint={t(
            "ローカルモデルに渡す num_ctx の上限です。モデルの公称最大値（128K など）はそのまま使いません。",
          )}
        >
          <Select
            value={data.local_context_window ?? ""}
            onChange={(event) =>
              patch({
                local_context_window: event.target.value
                  ? Number(event.target.value)
                  : null,
              })
            }
          >
            <option value="">{t("自動（8K）")}</option>
            <option value="4096">4K</option>
            <option value="8192">8K</option>
            <option value="16384">16K</option>
            <option value="32768">32K</option>
            <option value="65536">64K</option>
            <option value="131072">128K</option>
          </Select>
        </Field>
      </Card>

      <Card title={t("メモリ")} icon={<Brain size={13} />}>
        <ToggleRow
          label={t("会話から自動でメモリを作成")}
          hint={t(
            "応答のあとに、事実・好み・制約だけを抽出して保存します。「覚えて」「忘れて」の指示は常に即時処理されます。",
          )}
          checked={data.memory_auto_formation}
          onChange={(memory_auto_formation) => patch({ memory_auto_formation })}
        />
        <ToggleRow
          label={t("類似するメモリ同士を自動でリンクする")}
          hint={t(
            "抽出後に埋め込みの近傍を調べ、関連する Memory をリンクします。リンクは想起のたびに1ホップ展開されます。",
          )}
          checked={data.memory_link_embedding_neighbors}
          onChange={(memory_link_embedding_neighbors) =>
            patch({ memory_link_embedding_neighbors })
          }
        />
        <p className="m-0 text-xs text-muted">{t("既定はオフです。")}</p>
        <p className="m-0 text-xs text-muted">{packText("description")}</p>
        <Row>
          <Button
            size="sm"
            onClick={() => void exportMemoryPack()}
            disabled={packBusy}
          >
            <Download size={12} /> {packText("exportButton")}
          </Button>
          <Button
            size="sm"
            onClick={() => void importMemoryPack()}
            disabled={packBusy}
          >
            <Upload size={12} /> {packText("importButton")}
          </Button>
        </Row>
        {packNotice && (
          <Alert tone={packNotice.tone} className="whitespace-pre-line text-xs">
            {packNotice.text}
          </Alert>
        )}
      </Card>

      <Card title={t("ローカルデータ")} icon={<Trash2 size={13} />}>
        <p className="m-0 text-xs text-muted">
          {t(
            "入力履歴と下書きは端末の localStorage に保存されます。下書きは30日で期限切れになり、一時モードの送信は履歴に残りません。",
          )}
        </p>
        <Row>
          <Button
            size="sm"
            onClick={() => void clearHistory()}
            disabled={historyCount === 0}
          >
            <Trash2 size={12} />{" "}
            {tf("プロンプト履歴を消去 ({count})", { count: historyCount })}
          </Button>
          <Button
            size="sm"
            onClick={() => void clearDrafts()}
            disabled={draftCount === 0}
          >
            <Trash2 size={12} />{" "}
            {tf("下書きを消去 ({count})", { count: draftCount })}
          </Button>
        </Row>
      </Card>

      <Card title={t("データベースの暗号化")} icon={<Lock size={13} />}>
        <ToggleRow
          label={t("保存時の暗号化")}
          hint={t(
            "このビルドでは未対応です。データベースは平文SQLite（Codexの既定値と同じOFF）のため、OSのディスク暗号化（FileVault / BitLocker / LUKS）で保護してください。APIキーなどの秘密情報はマスター鍵（OSのKeychain）で暗号化してローカルに保存されます。",
          )}
          checked={false}
          disabled
          onChange={() => {}}
        />
        <p className="m-0 text-xs text-muted">
          {t(
            "Codexと互換なのは既定値（暗号化OFF）のみです。SQLCipher対応は今後のバージョンで提供予定です。",
          )}
        </p>
      </Card>

      {/* Network lived in its own low-frequency tab; it belongs beside the
          other runtime/app safety switches rather than as a peer of "一般". */}
      <NetworkSettings />
      {dialog}
    </Section>
  );
}

import { useSetupField } from "./setupDraft";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Cloud, ExternalLink, MonitorCog, Plug } from "lucide-react";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { t, tf } from "@/lib/i18n";
import { useApplySettings } from "@/lib/settings";
import {
  MODELS_QUERY_KEY,
  PROVIDERS_QUERY_KEY,
  useModels,
  useProviderPresets,
  useProviders,
} from "@/lib/queries";
import { Field, Row } from "@/components/layout";
import { ErrorBox } from "@/components/shared";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Segmented, SegmentedOption } from "@/components/ui/segmented";
import { Spinner } from "@/components/ui/spinner";
import type { SettingsView } from "@/lib/types";
import { LocalRuntimeScan } from "@/features/providers/LocalRuntimeScan";
import {
  ChatGptLoginCard,
  type ChatGptLogin,
} from "@/features/providers/ChatGptPanel";

/**
 * Step 1: connect a model provider.
 *
 * Two equally-weighted tabs because neither route is right for everyone: a
 * local runtime costs nothing and never leaves the machine, while a cloud API
 * is the only option for most people who do not already run Ollama. The local
 * tab leads because it needs no credential at all — the shortest possible path
 * from "installed the app" to "it answered".
 */
export function StepProvider({ onDone }: { onDone: () => void }) {
  const [savedTab, setTab] = useSetupField("provider");
  const tab = savedTab === "cloud" ? "cloud" : "local";

  return (
    <div className="flex flex-col gap-4">
      <Segmented aria-label={t("モデル提供元の種類")} className="w-full">
        {[
          {
            id: "local" as const,
            label: t("この PC で動かす"),
            Icon: MonitorCog,
          },
          { id: "cloud" as const, label: t("クラウド API"), Icon: Cloud },
        ].map((opt) => (
          <SegmentedOption
            key={opt.id}
            value={opt.id}
            label={opt.label}
            icon={<opt.Icon size={13} aria-hidden="true" />}
            selected={tab === opt.id}
            onSelect={setTab}
            data-testid={`onboarding-provider-tab-${opt.id}`}
          >
            {opt.label}
          </SegmentedOption>
        ))}
      </Segmented>

      <div className="grid gap-2 text-xs text-muted sm:grid-cols-2">
        <p>
          {t(
            "ローカル：このPCの推論サーバーに送信。モデルの導入と起動が必要です。通常はAPI利用料がかかりません。",
          )}
        </p>
        <p>
          {t(
            "クラウド：接続先の事業者に送信。APIキーやログインが必要で、契約に応じて料金が発生します。",
          )}
        </p>
      </div>
      {tab === "local" ? (
        <StepProviderLocal onDone={onDone} />
      ) : (
        <StepProviderCloud onDone={onDone} />
      )}
    </div>
  );
}

/** Local tab: delegate to the shared sweep, and treat "we found and imported
 * something" as the success signal rather than asking for a second click. */
function StepProviderLocal({ onDone }: { onDone: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs text-muted">
        {t("API キーは不要です。この端末の上だけで動きます。")}
      </p>
      <LocalRuntimeScan
        intro={t("LM Studio や Ollama などが起動中か調べます。")}
        emptyHint={t(
          "見つかりませんでした。LM Studio か Ollama を起動してからもう一度検出するか、「クラウド API」タブを使ってください。",
        )}
        onImported={onDone}
      />
    </div>
  );
}

/** Cloud tab: preset → base URL → key, then one button that both tests the
 * credential and pulls the model list. `connect_provider` is that button: it
 * fails with a readable message when the key, the URL or the account is wrong,
 * and it is the only thing that makes a freshly added provider usable. */
function StepProviderCloud({ onDone }: { onDone: () => void }) {
  const queryClient = useQueryClient();
  const applySettings = useApplySettings();
  const presets = useProviderPresets();
  const providers = useProviders();
  const models = useModels();

  const [presetSlug, setPresetSlug] = useSetupField("preset");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);

  const preset = presets.data?.find((p) => p.slug === presetSlug) ?? null;

  // A provider already on file for this preset (from a failed key attempt, or
  // one the user added in Settings) makes this step a pure "test + fetch" and
  // lets them correct the key. Matching on the preset is what makes a retry
  // reuse the row instead of hitting the backend's duplicate-label error.
  // Without a preset there is nothing to match, so a second provider can still
  // be added.
  const reusable =
    providers.data?.find((p) => !!presetSlug && p.preset === presetSlug) ??
    null;

  const connect = useMutation({
    mutationFn: async () => {
      setError(null);
      const provider = reusable
        ? await api.updateProvider({
            id: reusable.id,
            label: null,
            base_url: baseUrl || reusable.base_url,
            api_key: apiKey || null,
            enabled: null,
          })
        : await api.createProvider({
            preset_slug: preset?.slug ?? null,
            kind: preset?.kind ?? "compatible",
            label: preset?.label ?? t("プロバイダー"),
            base_url: baseUrl || (preset?.default_url ?? null),
            api_key: apiKey || null,
            enabled: true,
          });
      await api.connectProvider(provider.id);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: PROVIDERS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: MODELS_QUERY_KEY });
      onDone();
    },
    onError: (err) => {
      // `create_provider` already succeeded before the key check failed, so
      // refresh the list: otherwise the retry cannot see the row it should
      // update and tries to create a duplicate instead.
      void queryClient.invalidateQueries({ queryKey: PROVIDERS_QUERY_KEY });
      setError(errorMessage(err));
    },
  });

  return (
    <div className="flex flex-col gap-3">
      {/* A subscription login is a credential-free path into the cloud route,
          so it leads the form instead of hiding in Settings. */}
      <StepProviderChatGpt applySettings={applySettings} onDone={onDone} />

      <Alert tone="info">
        {t(
          "API キーのマスター鍵は OS の資格情報ストレージ（macOS Keychain / Windows Credential Manager）に保存され、API キー本体は AES-256-GCM で暗号化してローカルに保存されます。設定画面には表示されません。",
        )}
      </Alert>

      {reusable && (
        <Row>
          <Plug size={12} className="text-muted" />
          <span className="text-xs text-fg">
            {reusable.label}
            {reusable.has_api_key
              ? t("の設定を再利用します")
              : t("の設定を再利用します（キーを入力してください）")}
          </span>
          <code className="font-mono text-xs text-faint">
            {reusable.base_url ?? "—"}
          </code>
        </Row>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("プロバイダー")}>
          <Select
            value={presetSlug}
            onChange={(e) => {
              setPresetSlug(e.target.value);
              setApiKey("");
              const next = presets.data?.find((p) => p.slug === e.target.value);
              setBaseUrl(next?.default_url || "");
            }}
            disabled={presets.isPending}
          >
            <option value="">
              {presets.isPending ? t("読み込み中…") : t("選択してください…")}
            </option>
            {(presets.data ?? []).map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("接続先")}>
          <Input
            placeholder={t("プリセットを選ぶと入力されます")}
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </Field>
        <Field
          label={t("API キー")}
          hint={
            preset?.api_key_required
              ? t("このプロバイダーでは API キーが必要です")
              : t("このプロバイダーでは API キーは任意です")
          }
        >
          <Input
            type="password"
            placeholder="sk-…"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </Field>
      </div>

      <Row>
        <Button
          variant="primary"
          disabled={
            (!reusable && !presetSlug) ||
            connect.isPending ||
            // A preset that declares a key requirement is not going to answer
            // without one, and the resulting HTTP 401 is a much worse error to
            // read than saying so here. A reusable row that already has a key
            // can be tested without retyping it.
            (!!preset?.api_key_required &&
              !reusable?.has_api_key &&
              !apiKey.trim())
          }
          onClick={() => connect.mutate()}
        >
          {connect.isPending ? <Spinner size={12} /> : <Plug size={12} />}
          {connect.isPending ? t("確認中…") : t("接続してモデル一覧を取得")}
        </Button>
        {(models.data?.length ?? 0) > 0 && (
          <Badge tone="success" size="sm">
            {tf("{n} モデル", { n: models.data?.length ?? 0 })}
          </Badge>
        )}
      </Row>

      {error && <ErrorBox error={error} />}
    </div>
  );
}

/**
 * Credential-free cloud route: enable the (unofficial) ChatGPT integration,
 * create its provider and run the device-code login right here in the wizard.
 * The card is deliberately shown above the API-key form so someone with a
 * subscription never has to find Settings first.
 */
function StepProviderChatGpt({
  applySettings,
  onDone,
}: {
  applySettings: (patch: Partial<SettingsView>) => Promise<void>;
  onDone: () => void;
}) {
  const [login, setLogin] = useState<ChatGptLogin | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const start = async () => {
    setError(null);
    setBusy(true);
    try {
      await applySettings({ chatgpt_enabled: true });
      const provider = await api.chatgptEnsure();
      const started = await api.chatgptDeviceStart(provider.id);
      setLogin({ ...started, providerId: provider.id, status: "pending" });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const complete = async () => {
    const current = login;
    setLogin(null);
    if (!current) return;
    try {
      await api.connectProvider(current.providerId);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const cancel = () => {
    const current = login;
    setLogin(null);
    if (current) {
      void api.chatgptDeviceCancel(current.login_id).catch(() => undefined);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-2.5 rounded-xl border border-line bg-surface p-3.5">
        <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand">
          <ExternalLink size={13} aria-hidden="true" />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs font-medium text-fg">
            {t("ChatGPT ログイン（非公式）")}
          </span>
          <span className="text-2xs leading-5 text-muted">
            {t(
              "API キーなしでログインできます。ブラウザでワンタイムコードを入力します。",
            )}
          </span>
        </div>
      </div>
      {!login && (
        <Row>
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => void start()}
          >
            {busy ? <Spinner size={12} /> : <ExternalLink size={12} />}
            {t("ChatGPT でログイン")}
          </Button>
        </Row>
      )}
      {login && (
        <ChatGptLoginCard
          login={login}
          onComplete={() => void complete()}
          onFailed={(message) => {
            setError(message);
            setLogin(null);
          }}
          onCancel={cancel}
        />
      )}
      {error && <ErrorBox error={error} />}
    </div>
  );
}

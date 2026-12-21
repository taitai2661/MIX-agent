import { Activity, AlertTriangle, MonitorSmartphone } from "lucide-react";
import { t } from "@/lib/i18n";
import { useSettingsForm } from "@/lib/settings";
import { useLiveActivityStatus } from "@/lib/queries";
import { Card, Section } from "@/components/layout";
import { ToggleRow } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { ErrorAlert } from "@/components/shared";

function reasonText(reason: string | null | undefined): string {
  switch (reason) {
    case "os_unsupported":
      return t("macOS 27.3以降が必要です。");
    case "extension_missing":
      return t(
        "この起動方法（開発ビルドなど）ではLive Activitiesを利用できません。バンドル版アプリをインストールして起動してください。",
      );
    case "safe_mode":
      return t("セーフモード中はLive Activitiesを無効にしています。");
    case "system_disabled":
      return t(
        "システム設定でLive Activitiesが無効になっています。「システム設定 > 通知 > MIX-agent Desktop」で許可してください。",
      );
    case "disabled":
      return t("設定で無効にしています。");
    default:
      return t("このMacではLive Activitiesを利用できません。");
  }
}

export function LiveActivitySettings() {
  const { data, patch, loaded } = useSettingsForm();
  const status = useLiveActivityStatus();
  const supported = status.data?.supported ?? false;
  const authorized = status.data?.authorized ?? false;
  const active = status.data?.active ?? false;
  const reason = status.data?.reason;

  return (
    <Section>
      {status.isError && <ErrorAlert error={status.error} />}
      <Card title={t("Live Activities")} icon={<Activity size={13} />}>
        <ToggleRow
          label={t("Live Activitiesを表示")}
          hint={t(
            "実行中のエージェントの状況をmacOSのメニューバーとDynamic Islandに表示します。",
          )}
          checked={data.live_activities_enabled}
          onChange={(value) => patch({ live_activities_enabled: value })}
          disabled={!loaded || (!supported && !data.live_activities_enabled)}
        />
        <ToggleRow
          label={t("タイトルと詳細を表示")}
          hint={t(
            "オフの場合は進行状況のみ表示し、スレッド名・質問・エラー内容などは表示しません。",
          )}
          checked={data.live_activities_show_details}
          onChange={(value) => patch({ live_activities_show_details: value })}
          disabled={!loaded || !data.live_activities_enabled}
        />
        <p className="m-0 text-xs text-muted">
          {t(
            "実行中のタスクがないときは表示されません。Live Activityを閉じた場合は、実行中のタスクが切り替わるまで再表示されません。",
          )}
        </p>
        {!supported && (
          <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-fg">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">
                {t("このMacではLive Activitiesを利用できません")}
              </span>
              <span className="text-muted">{reasonText(reason)}</span>
            </div>
          </div>
        )}
        {supported && !authorized && (
          <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-fg">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">
                {t("システム設定でLive Activitiesが無効になっています")}
              </span>
              <span className="text-muted">
                {t(
                  "「システム設定 > 通知 > MIX-agent Desktop」でLive Activitiesを許可してください。",
                )}
              </span>
            </div>
          </div>
        )}
      </Card>

      <Card title={t("表示状態")} icon={<MonitorSmartphone size={13} />}>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted">{t("設定")}</span>
            <Badge tone={data.live_activities_enabled ? "success" : "neutral"}>
              {data.live_activities_enabled ? t("有効") : t("無効")}
            </Badge>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted">{t("システム許可")}</span>
            <Badge tone={authorized ? "success" : "neutral"}>
              {authorized ? t("許可済み") : t("無効")}
            </Badge>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted">{t("メニューバー")}</span>
            <Badge tone={active ? "success" : "neutral"}>
              {active ? t("表示中") : t("非表示")}
            </Badge>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted">{t("対応OS")}</span>
            <span className="text-xs text-fg">macOS 27.3+</span>
          </div>
        </div>
      </Card>
    </Section>
  );
}

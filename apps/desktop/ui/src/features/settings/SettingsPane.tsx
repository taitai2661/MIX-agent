import { useEffect, useRef, useState } from "react";
import {
  Activity,
  Archive,
  BookOpen,
  Brain,
  Globe2,
  Layers,
  Palette,
  Plug,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  Zap,
} from "lucide-react";
import { t } from "@/lib/i18n";
import { prefersReducedMotion } from "@/lib/motion";
import { useSettingsForm, useSettingsSaveStatus } from "@/lib/settings";
import { useUi, type SettingsTab } from "@/lib/ui";
import { Badge } from "@/components/ui/badge";
import { ErrorAlert } from "@/components/shared";
import { NavRow, SectionLabel } from "@/components/layout";
import { SearchField, Select } from "@/components/ui/input";
import { AppearanceSettings } from "./AppearanceSettings";
import { GeneralSettings } from "./GeneralSettings";
import { UpdateSettings } from "./UpdateSettings";
import { BackupSettings } from "./BackupSettings";
import { ProvidersPane } from "@/features/providers/ProvidersPane";
import { ModelsPane } from "@/features/providers/ModelsPane";
import { ToolsPane } from "@/features/tools/ToolsPane";
import { McpPane } from "@/features/mcp/McpPane";
import { MemoryPane } from "@/features/memory/MemoryPane";
import { KnowledgePane } from "@/features/knowledge/KnowledgePane";
import { SkillsPane } from "@/features/skills/SkillsPane";
import { BrowserPane } from "@/features/browser/BrowserPane";
import { isMacPlatform } from "@/lib/platform";
import {
  matchSettingsAnchors,
  type SettingsAnchor,
} from "@/lib/settingsAnchors";
import { DiagnosticsPane } from "@/features/system/DiagnosticsPane";
import { SpotlightSettings } from "./SpotlightSettings";
import { LiveActivitySettings } from "./LiveActivitySettings";

interface SettingsTabEntry {
  id: SettingsTab;
  label: string;
  icon: React.ReactNode;
  /** Extra terms the settings search should match (API key, localhost, …). */
  keywords?: readonly string[];
}

/**
 * Settings navigation grouped by what the user is trying to do, not by how the
 * backend is organised. The previous three groups ("アプリ / 構成 / ナレッジ")
 * mixed model setup with backups and pushed 17 equally-weighted tabs; finding
 * "where do I connect a model?" meant scanning the whole list.
 */
const SETTINGS_NAV: { title: string; tabs: SettingsTabEntry[] }[] = [
  {
    title: "基本",
    tabs: [
      {
        id: "general",
        label: "一般",
        icon: <Zap size={15} />,
        // Both vocabularies: the English UI has to find a tab by its English
        // name too, not only by the Japanese canonical keyword.
        keywords: [
          "スタートアップ",
          "startup",
          "自動起動",
          "auto start",
          "プロンプト履歴",
          "prompt history",
          "下書き",
          "draft",
          "予算",
          "budget",
          "承認期限",
          "approval timeout",
          "承認",
          "approval",
          "サンドボックス",
          "sandbox",
          "検証コマンド",
          "verification",
          "フォーマット",
          "format",
          "暗号化",
          "encryption",
          "データベース",
          "database",
          "ネットワーク",
          "network",
          "localhost",
          "egress",
          "許可リスト",
          "allowlist",
          "api",
        ],
      },
      {
        id: "appearance",
        label: "外観",
        icon: <Palette size={15} />,
        keywords: [
          "テーマ",
          "theme",
          "ダーク",
          "dark",
          "ライト",
          "light",
          "言語",
          "language",
          "文字",
          "font",
          "コード折り返し",
          "code wrap",
          "wrap",
        ],
      },
    ],
  },
  {
    title: "モデルと接続",
    tabs: [
      {
        id: "providers",
        label: "プロバイダー",
        icon: <Layers size={15} />,
        keywords: [
          "apiキー",
          "api key",
          "base url",
          "endpoint",
          "接続",
          "connection",
          "ollama",
          "lm studio",
          "ローカル",
          "local",
          "chatgpt",
          "codex",
          "provider",
        ],
      },
      {
        id: "models",
        label: "モデル",
        icon: <Sparkles size={15} />,
        keywords: [
          "モデル一覧",
          "model list",
          "既定モデル",
          "default model",
          "vision",
          "コンテキスト",
          "context",
        ],
      },
    ],
  },
  {
    title: "拡張機能",
    tabs: [
      {
        id: "tools",
        label: "ツール",
        icon: <Wrench size={15} />,
        keywords: [
          "ツール",
          "tools",
          "許可",
          "permission",
          "実行",
          "run",
          "ブラウザ",
          "browser",
          "ターミナル",
          "terminal",
        ],
      },
      {
        id: "mcp",
        label: "MCP",
        icon: <Plug size={15} />,
        keywords: ["mcp", "サーバー", "server", "oauth", "接続", "connection"],
      },
      {
        id: "skills",
        label: "スキル",
        icon: <Terminal size={15} />,
        keywords: ["スキル", "skill", "個人", "personal", "発見", "discovery"],
      },
    ],
  },
  {
    title: "データと検索",
    tabs: [
      {
        id: "memory",
        label: "メモリ",
        icon: <Brain size={15} />,
        keywords: [
          "メモリ",
          "memory",
          "記憶",
          "remember",
          "自動形成",
          "automatic",
          "埋め込み",
          "embedding",
        ],
      },
      {
        id: "knowledge",
        label: "ナレッジ",
        icon: <BookOpen size={15} />,
        keywords: [
          "ナレッジ",
          "knowledge",
          "文書",
          "document",
          "検索",
          "search",
          "インデックス",
          "index",
        ],
      },
      {
        id: "browser",
        label: "ブラウザ",
        icon: <Globe2 size={15} />,
        keywords: [
          "ブラウザ",
          "browser",
          "セッション",
          "session",
          "ダウンロード",
          "download",
          "プロファイル",
          "profile",
        ],
      },
    ],
  },
  {
    title: "アプリ",
    tabs: [
      {
        id: "updates",
        label: "アップデート",
        icon: <RefreshCw size={15} />,
        keywords: [
          "更新",
          "update",
          "バージョン",
          "version",
          "自動チェック",
          "auto check",
          "ダウンロード",
          "download",
        ],
      },
      {
        id: "backup",
        label: "バックアップ",
        icon: <Archive size={15} />,
        keywords: [
          "バックアップ",
          "backup",
          "復元",
          "restore",
          "エクスポート",
          "export",
          "インポート",
          "import",
        ],
      },
    ],
  },
  {
    title: "詳細・診断",
    tabs: [
      {
        id: "spotlight",
        label: "Spotlight",
        icon: <Search size={15} />,
        keywords: [
          "spotlight",
          "macos",
          "システム検索",
          "system search",
          "索引",
          "index",
        ],
      },
      {
        id: "live-activity",
        label: "Live Activities",
        icon: <Activity size={15} />,
        keywords: [
          "live activity",
          "live activities",
          "macos",
          "メニューバー",
          "menu bar",
          "dynamic island",
          "通知",
          "notification",
        ],
      },
      {
        id: "diagnostics",
        label: "診断",
        icon: <ShieldCheck size={15} />,
        keywords: [
          "診断",
          "diagnostics",
          "ログ",
          "logs",
          "uxイベント",
          "ux events",
          "パフォーマンス",
          "performance",
          "ヘルス",
          "health",
        ],
      },
    ],
  },
];

const ALL_TABS = SETTINGS_NAV.flatMap((s) => s.tabs);

/** "予算" etc. → the exact tab and card, instead of only filtering the nav. */
function AnchorMatches({
  matches,
  onSelect,
}: {
  matches: readonly SettingsAnchor[];
  onSelect: (anchor: SettingsAnchor) => void;
}) {
  if (matches.length === 0) return null;
  return (
    <nav className="flex flex-col gap-0.5" aria-label={t("設定項目")}>
      <SectionLabel>{t("設定項目")}</SectionLabel>
      {matches.map((anchor) => {
        const tab = ALL_TABS.find((entry) => entry.id === anchor.tab);
        return (
          <button
            key={anchor.id}
            type="button"
            onClick={() => onSelect(anchor)}
            className="flex min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-start transition-colors hover:bg-hover focus-visible:bg-hover"
            title={tab ? `${t(tab.label)} › ${t(anchor.label)}` : undefined}
          >
            <span className="min-w-0 flex-1 truncate text-xs text-fg">
              {t(anchor.label)}
            </span>
            <span className="shrink-0 text-2xs text-faint">
              {tab ? t(tab.label) : ""}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

export function SettingsPane() {
  const activeTab = useUi((s) => s.settingsTab);
  const setSettingsTab = useUi((s) => s.setSettingsTab);
  // Every tab writes through `useSettingsAutosave` (mounted at the app root).
  // This pane only shows the writer's status and a load failure.
  const { query: settings } = useSettingsForm();
  const saveStatus = useSettingsSaveStatus((s) => s.status);
  const [filter, setFilter] = useState("");
  const [focusTarget, setFocusTarget] = useState<{
    tab: SettingsTab;
    phrase: string;
    /** Allows re-selecting the same result to scroll again. */
    nonce: number;
  } | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const flashTimer = useRef<number | null>(null);
  const query = filter.trim().toLowerCase();
  const anchorMatches = matchSettingsAnchors(filter, t);
  const matchesTab = (tab: SettingsTabEntry) =>
    !query ||
    t(tab.label).toLowerCase().includes(query) ||
    tab.label.toLowerCase().includes(query) ||
    (tab.keywords ?? []).some(
      (keyword) =>
        keyword.toLowerCase().includes(query) ||
        // A keyword that exists in the dictionary is also searchable by its
        // English wording while the UI is in `en` mode.
        t(keyword).toLowerCase().includes(query),
    );
  const macOnlyTab = (tab: SettingsTabEntry) =>
    tab.id !== "spotlight" && tab.id !== "live-activity"
      ? true
      : isMacPlatform();
  const visibleSections = SETTINGS_NAV.map((section) => ({
    ...section,
    tabs: section.tabs.filter((tab) => macOnlyTab(tab) && matchesTab(tab)),
  })).filter((section) => section.tabs.length > 0);
  const visibleTabs = visibleSections.flatMap((section) => section.tabs);
  const platformTabs = ALL_TABS.filter(macOnlyTab);

  const goToAnchor = (anchor: SettingsAnchor) => {
    setSettingsTab(anchor.tab);
    setFilter("");
    setFocusTarget({
      tab: anchor.tab,
      phrase: t(anchor.label),
      nonce: Date.now(),
    });
  };

  // Scroll after the target tab has rendered. Two frames: the first lets the
  // tab switch commit, the second lets its cards lay out before measuring.
  useEffect(() => {
    if (!focusTarget || activeTab !== focusTarget.tab) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        const root = contentRef.current;
        if (!root) return;
        const phrase = focusTarget.phrase.toLowerCase();
        // Prefer the shortest matching text node: a section's own textContent
        // contains every child, so the naive first match would always be the
        // outer page and scroll nowhere useful.
        const candidates = Array.from(
          root.querySelectorAll<HTMLElement>("h3,label,span,p,button"),
        ).filter((el) => {
          const text = (el.textContent ?? "").toLowerCase();
          return text.includes(phrase) && text.length <= phrase.length + 80;
        });
        const target = candidates.sort(
          (a, b) => (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0),
        )[0];
        const section = target?.closest("section") ?? target;
        if (!section) return;
        section.scrollIntoView?.({
          behavior: prefersReducedMotion() ? "auto" : "smooth",
          block: "center",
        });
        // The result button that had focus is unmounted when the filter clears;
        // move focus to the revealed section so keyboard users are not dropped
        // onto <body> after jumping to an anchor.
        if (section instanceof HTMLElement) {
          section.tabIndex = -1;
          section.focus({ preventScroll: true });
        }
        section.classList.remove("settings-flash");
        void section.offsetWidth;
        section.classList.add("settings-flash");
        if (flashTimer.current !== null) {
          window.clearTimeout(flashTimer.current);
        }
        flashTimer.current = window.setTimeout(() => {
          section.classList.remove("settings-flash");
          flashTimer.current = null;
        }, 1800);
      });
    });
    return () => {
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
    };
  }, [focusTarget, activeTab]);

  useEffect(
    () => () => {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    },
    [],
  );

  return (
    <div className="flex min-h-0 flex-1">
      <aside
        className="hidden w-56 shrink-0 flex-col gap-4 overflow-y-auto border-e border-line bg-sidebar p-2.5 md:flex"
        aria-label={t("設定")}
      >
        <div className="flex items-center gap-1.5 px-1.5 pt-1 text-sm font-semibold text-fg">
          <Settings2 size={16} className="text-faint" />
          {t("設定")}
        </div>
        <SearchField
          icon={<Search size={13} />}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t("設定を検索")}
          aria-label={t("設定を検索")}
          {...(filter
            ? { onClear: () => setFilter(""), clearLabel: t("クリア") }
            : {})}
        />
        <AnchorMatches matches={anchorMatches} onSelect={goToAnchor} />
        {visibleSections.length === 0 && anchorMatches.length === 0 && (
          <p className="px-1.5 py-2 text-xs text-faint">
            {t("一致する設定がありません")}
          </p>
        )}
        {visibleSections.map((section) => (
          <nav
            key={section.title}
            className="flex flex-col gap-0.5"
            aria-label={t(section.title)}
          >
            <SectionLabel>{t(section.title)}</SectionLabel>
            {section.tabs.map((tab) => (
              <NavRow
                key={tab.id}
                icon={tab.icon}
                selected={activeTab === tab.id}
                onClick={() => setSettingsTab(tab.id)}
              >
                {t(tab.label)}
              </NavRow>
            ))}
          </nav>
        ))}
      </aside>

      {/* `min-w-0` is load-bearing: without it this column refuses to shrink
          below its content's min-content width, so a wide DataTable (providers,
          models, tools, MCP) pushed the whole pane past the window edge. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Matches `Page`'s header (sticky, `max-w-content` measure) so the
            title lines up with the cards below on wide windows. The wrapping
            row and the `md:hidden` select keep the narrow-screen behaviour. */}
        <header className="sticky top-0 z-10 flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-bg-veil px-6 py-3.5 backdrop-blur-md">
          <div className="mx-auto flex w-full max-w-content items-center gap-3">
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-base font-semibold tracking-tight text-fg">
                {t(
                  platformTabs.find((tab) => tab.id === activeTab)?.label ??
                    "設定",
                )}
              </h1>
            </div>
            <div
              role="status"
              aria-live="polite"
              className="flex shrink-0 items-center gap-2"
            >
              <span className="truncate text-2xs text-faint">
                {t("変更は自動保存されます")}
              </span>
              {saveStatus === "saving" && (
                <Badge tone="warning">{t("保存中…")}</Badge>
              )}
              {saveStatus === "saved" && (
                <Badge tone="success">{t("保存しました")}</Badge>
              )}
              {saveStatus === "error" && (
                <Badge tone="danger">{t("保存できませんでした")}</Badge>
              )}
            </div>
          </div>
          {/* Narrow screens hide the sidebar: the search field and select take
              over section switching. Without the search here the settings
              search disappeared entirely below `md`. */}
          <div className="mx-auto flex w-full max-w-content flex-col gap-2 md:hidden">
            <SearchField
              icon={<Search size={13} />}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t("設定を検索")}
              aria-label={t("設定を検索")}
              {...(filter
                ? { onClear: () => setFilter(""), clearLabel: t("クリア") }
                : {})}
            />
            <AnchorMatches matches={anchorMatches} onSelect={goToAnchor} />
            <Select
              aria-label={t("設定セクションを選択")}
              value={activeTab}
              onChange={(e) => setSettingsTab(e.target.value as SettingsTab)}
            >
              {(visibleTabs.length > 0 ? visibleTabs : platformTabs).map(
                (tab) => (
                  <option key={tab.id} value={tab.id}>
                    {t(tab.label)}
                  </option>
                ),
              )}
            </Select>
          </div>
        </header>

        {/* Same content measure as every other top-level pane. This body used
            to be full-bleed, so settings cards were the only thing in the app
            that stretched to the window edges. */}
        <div
          ref={contentRef}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        >
          <div className="mx-auto flex w-full max-w-content flex-col gap-4 px-6 py-6">
            {/* A failed `get_settings` used to leave every control silently on
                its default while Save stayed disabled with no explanation. */}
            {settings.isError && <ErrorAlert error={settings.error} />}

            {activeTab === "appearance" && <AppearanceSettings />}
            {activeTab === "general" && <GeneralSettings />}
            {activeTab === "updates" && <UpdateSettings />}
            {activeTab === "backup" && <BackupSettings />}
            {activeTab === "spotlight" && <SpotlightSettings />}
            {activeTab === "live-activity" && <LiveActivitySettings />}
            {activeTab === "providers" && <ProvidersPane />}
            {activeTab === "models" && <ModelsPane />}
            {activeTab === "tools" && <ToolsPane />}
            {activeTab === "mcp" && <McpPane />}
            {activeTab === "memory" && <MemoryPane />}
            {activeTab === "knowledge" && <KnowledgePane />}
            {activeTab === "skills" && <SkillsPane />}
            {activeTab === "browser" && <BrowserPane />}
            {activeTab === "diagnostics" && <DiagnosticsPane />}
          </div>
        </div>
      </div>
    </div>
  );
}

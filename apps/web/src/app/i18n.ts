import { useSyncExternalStore } from "react";

import { safeStorage } from "@/lib/storage";
import { sharedEn } from "./i18n.shared";

export type Language = "ja" | "en";
const key = "mix-agent-language";
const listeners = new Set<() => void>();

export function browserLanguage(
  languages: readonly string[] = typeof navigator === "undefined"
    ? []
    : navigator.languages,
): Language {
  for (const value of languages) {
    // Match the Desktop detector: language tags are matched by prefix, so
    // "en-US", "en_GB" and even "english" resolve to English. Undetectable
    // browsers default to English (Desktop's behaviour) rather than Japanese.
    if (value.toLowerCase().startsWith("ja")) return "ja";
    if (value.toLowerCase().startsWith("en")) return "en";
  }
  return "en";
}

function initialLanguage(): Language {
  if (typeof document === "undefined") return "en";
  const saved = safeStorage.get(key);
  return saved === "ja" || saved === "en" ? saved : browserLanguage();
}

let language: Language = initialLanguage();
if (typeof document !== "undefined") document.documentElement.lang = language;

export function getLanguage() {
  return language;
}
export function setLanguage(value: Language) {
  if (language === value) return;
  language = value;
  safeStorage.set(key, value);
  if (typeof document !== "undefined") document.documentElement.lang = value;
  listeners.forEach((listener) => listener());
}
export function useLanguage() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getLanguage,
    getLanguage,
  );
}

export const en: Record<string, string> = {
  // Shared keys are generated from packages/i18n/en.shared.json. Only
  // edition-specific labels belong below.
  ...sharedEn,
  "アシスタント設定": "Assistants",
  "新しいチャット": "New chat",
  "{mod}+Enterで送信 / Enterで改行":
    "{mod}+Enter to send / Enter for a new line",
  "確定": "Confirm",
  "確認": "Confirm",
  "通信に失敗しました": "Connection failed",
  "処理に失敗しました": "Operation failed",
  "リクエストがタイムアウトしました": "Request timed out",
  "リクエストを中断しました": "Request interrupted",
  "ストリーム接続が切れました。状態は自動更新しています。":
    "The stream disconnected. Status is updating automatically.",
  "ようこそ、MIX agentへ。": "Welcome to MIX agent.",
  "おかえりなさい。": "Welcome back.",
  "まずは管理者アカウントを作成しましょう。":
    "Create an administrator account to get started.",
  "あなたのワークスペースにログインします。": "Sign in to your workspace.",
  "ユーザー名": "Username",
  "パスワード": "Password",
  "12文字以上。API Keyとは別のパスワードです。":
    "At least 12 characters. This password is separate from your API keys.",
  "処理中…": "Working…",
  "{count} 件": "{count} items",
  "{count} 件接続中": "{count} connected",
  "{count} ドメイン": "{count} domains",
  "{minutes}分・{steps}ステップ・{calls} Tool Call":
    "{minutes} min · {steps} steps · {calls} tool calls",
  "30日間": "Last 30 days",
  "選択したチェックポイントから再開します。結果不明の操作は破棄されます。":
    "Resume from the selected checkpoint. Operations with an unknown result are discarded.",
  "ChatGPTのように、ユーザーについての短い事実を1件ずつ保存します。":
    "Save short facts about the user one at a time, like ChatGPT does.",
  "まだ記憶がありません。「覚える」から追加するか、「○○を覚えて」と話しかけてください。":
    "No memories yet. Add one from “Remember”, or say “remember …” in chat.",
  "短い事実を1件ずつ保存します（200字以内推奨）。重複は自動で無視されます。":
    "Save one short fact at a time (200 characters recommended). Duplicates are ignored automatically.",
  "現在のデータをバックアップ内容に置き換えます。現在のバックアップを確保しましたか？":
    "Replace the current data with the backup contents. Have you saved a current backup?",
  "※API Keyは暗号化して保存されます。スキップして後から設定することも可能です。":
    "API keys are stored encrypted. You can skip this and configure it later.",
  "追加のモデル設定やMCPツールの追加は、左下の「設定」からいつでも行えます。":
    "You can add models and MCP tools any time from “Settings” at the bottom left.",
  "Agent Skills（SKILL.md）の取り込み・書き出しと、検証済み手順の再利用。":
    "Import and export Agent Skills (SKILL.md) and reuse verified procedures.",
  "ワークスペースを作成": "Create workspace",
  "ログイン": "Sign in",
  "接続先のAI Providerへ送信した内容は、そのProviderの規約に従います。":
    "Content sent to an AI provider is subject to that provider's terms.",
  "初期セットアップ": "Initial setup",
  "次へ": "Next",
  "Browserを導入する": "Install Browser",
  "Webページの閲覧と操作に使用します":
    "For browsing and interacting with web pages",
  "数百MBのダウンロードが必要です。後から設定画面で導入・再試行できます。":
    "This downloads several hundred MB. You can install or retry later in Settings.",
  "Playwright Chromiumを専用コンテナへ導入します。セットアップ完了後にバックグラウンドで始まるため、待たずに使い始められます。":
    "Install Playwright Chromium in a dedicated container. Installation starts in the background after setup.",
  "表示テーマ": "Appearance",
  "ライト、ダーク、またはOSの設定に合わせて表示を切り替えます。":
    "Choose light, dark, or system appearance.",
  "既定モデル": "Default model",
  "ブラウザーの言語から初期値を選びます。変更内容はアカウントに保存されます。":
    "Initially selected from your browser. Changes are saved to your account.",
  "概要": "Overview",
  "ワークスペースを管理": "Manage your workspace",
  "統計": "Statistics",
  "障害診断": "Diagnostics",
  "Web検索": "Web search",
  "Tools・権限": "Tools & permissions",
  "アカウント・安全性": "Account & security",
  "定期実行": "Schedules",
  "会話を管理": "Manage conversations",
  "ごみ箱": "Trash",
  "メインメニュー": "Main menu",
  "メニューを閉じる": "Close menu",
  "サイドバーの幅を調整": "Resize sidebar",
  "メニュー": "Menu",
  "サイドバーを折りたたむ": "Collapse sidebar",
  "サイドバーを展開する": "Expand sidebar",
  "セルフホスト": "Self-hosted",
  "グループに移動": "Move to group",
  "未分類": "Uncategorized",
  "アーカイブ": "Archive",
  "ピン留めを外す": "Unpin",
  "アシスタント": "Assistant",
  "アンインストール": "Uninstall",
  "インストール": "Install",
  "カスタム接続方式": "Custom connection",
  "サービス状態": "Service status",
  "タイムゾーン": "Time zone",
  "ツール実行履歴": "Tool history",
  "バックアップから復元": "Restore backup",
  "バックアップを作成": "Create backup",
  "バックアップファイル": "Backup file",
  "パスワードを変更": "Change password",
  "パッケージを導入": "Install package",
  "ブラウザへの入力": "Browser input",
  "ブラウザ操作画面": "Browser controls",
  "ブラウザ画面": "Browser view",
  "ブラウザ画面の拡大表示": "Expand browser view",
  "プロジェクトの指示": "Project instructions",
  "プロジェクトを削除": "Delete project",
  "ページの言語": "Page language",
  "モデルID": "Model ID",
  "モデル別の詳細": "Model details",
  "ユーザーMemoryを使用する": "Use user memory",
  "ユーザー名を保存": "Save username",
  "ユーザー名を変更": "Change username",
  "ログイン中のセッション": "Active sessions",
  "ログイン履歴": "Login history",
  "上へ": "Up",
  "下へ": "Down",
  "今すぐ確認": "Check now",
  "今すぐ取得": "Fetch now",
  "今回のみ": "This time only",
  "他の端末をログアウト": "Sign out other devices",
  "会話": "Conversation",
  "会話からMemory・Skillを自動で学習する":
    "Automatically learn Memory and Skills from conversations",
  "会話で利用する": "Use in conversations",
  "会話とTool実行概要": "Conversation and tool summary",
  "会話と添付名": "Conversations and attachment names",
  "会話を検索": "Search conversations",
  "使用するSkill": "Skills to use",
  "使用可能Tool": "Available tools",
  "保存済みAgentを独立実行": "Run a saved agent independently",
  "保持データから再導入": "Reinstall from saved data",
  "信頼度:": "Confidence:",
  "停止中の最新1回を復旧時に実行": "Run the latest missed job after resuming",
  "全端末をログアウト": "Sign out all devices",
  "初回出力:": "First output:",
  "参照したい資料を貼り付け": "Paste reference material",
  "取得メタデータと根拠": "Retrieved metadata and evidence",
  "回答のみ": "Answer only",
  "外部サービスを、Agentが使えるToolとして接続します。":
    "Connect external services as tools for agents.",
  "失敗（30日）": "Failures (30 days)",
  "安全にインストール中…": "Installing safely…",
  "完了:": "Completed:",
  "定期実行の完了・失敗などを、このブラウザに通知します。":
    "Notify this browser when scheduled runs complete or fail.",
  "定期実行はまだありません。": "No scheduled runs yet.",
  "定期実行を作成": "Create scheduled run",
  "実行する": "Run",
  "実行中のモデル切替": "Switch models during a run",
  "実行予算:": "Run budget:",
  "実行回数": "Runs",
  "実行履歴": "Run history",
  "実行履歴はまだありません。": "No run history yet.",
  "実行方式:": "Run method:",
  "実行時の扱い": "Run behavior",
  "実行時ネットワーク": "Network access at runtime",
  "対応機能は自動で確認されます。必要な場合のみ手動で設定できます。":
    "Supported features are checked automatically. Configure manually only when needed.",
  "対象を選択": "Select target",
  "対象期間": "Period",
  "この操作を常に許可": "Always allow this action",
  "平均:": "Average:",
  "平均TPS": "Average TPS",
  "引数（JSON配列）": "Arguments (JSON array)",
  "役割と使えるToolを決めて、自分に合ったアシスタントに。":
    "Set a role and available tools for your assistant.",
  "従来の接続設定（編集時のみ）": "Legacy connection settings (edit only)",
  "必要なSecret": "Required secrets",
  "忘れる": "Forget",
  "応答方法": "Response style",
  "モデルと応答方法": "Model & response style",
  "文脈": "Context",
  "アシスタントと権限": "Assistant & permissions",
  "思考の要約（Provider提供）": "Reasoning summary (provider supplied)",
  "成功率": "Success rate",
  "成果物をダウンロード": "Download artifact",
  "手動追加": "Add manually",
  "手順": "Steps",
  "承認前に手動操作": "Manual action before approval",
  "拒否": "Deny",
  "接続を追加": "Add connection",
  "接続テスト": "Test connection",
  "接続方式": "Connection method",
  "接続状態": "Connection status",
  "操作": "Actions",
  "操作タイムアウト": "Action timeout",
  "新しいパスワード": "New password",
  "新しいパスワード（確認）": "Confirm new password",
  "新しいフォルダ": "New folder",
  "新しいフォルダ名": "New folder name",
  "新しいプロジェクト": "New project",
  "新しいユーザー名": "New username",
  "既存会話へ投稿": "Post to existing conversation",
  "既読": "Read",
  "明示したLAN・ローカル接続先を許可":
    "Allow explicitly listed LAN and local destinations",
  "暗号化パスフレーズ": "Encryption passphrase",
  "書き出し範囲": "Export scope",
  "最大Tool Call数": "Maximum tool calls",
  "最大モデル呼び出し回数": "Maximum model calls",
  "最大出力Token": "Maximum output tokens",
  "最大実行時間（秒）": "Maximum runtime (seconds)",
  "最終確認:": "Last checked:",
  "最近の失敗・中断": "Recent failures and interruptions",
  "未読通知": "Unread notifications",
  "検索をクリア": "Clear search",
  "検索バックエンド": "Search backend",
  "検索結果件数": "Number of search results",
  "検証して復元": "Verify and restore",
  "標準": "Standard",
  "標準Agent": "Default agent",
  "標準を使用": "Use default",
  "権限の適用先": "Permission scope",
  "権限を設定するAgent": "Agent to configure",
  "毎回送るプロンプト": "Prompt sent each time",
  "添付": "Attach",
  "添付解除": "Remove attachment",
  "現在のTool権限の内訳": "Current tool permissions",
  "現在のアシスタントに適用されるTool権限":
    "Tool permissions for this assistant",
  "現在のパスワード": "Current password",
  "現在の設定": "Current settings",
  "画像を読み込まない": "Don't load images",
  "画面サイズ": "Viewport size",
  "画面履歴": "Screen history",
  "確認して再開": "Review and resume",
  "空欄で保持、{}でSecretを削除":
    "Leave blank to keep; use {} to delete the secret",
  "統計を読み込んでいます…": "Loading statistics…",
  "良い回答": "Good answer",
  "良くない回答": "Poor answer",
  "要求回数の上限": "Request limit",
  "設定の概要": "Settings overview",
  "設定を保存": "Save settings",
  "設定を確認": "Review settings",
  "設定を追加": "Add setting",
  "許可ドメイン": "Allowed domains",
  "該当するMCPがありません": "No matching MCP server",
  "該当するモデルがありません。": "No matching models.",
  "該当する会話はありません。": "No matching conversations.",
  "調査モード": "Research mode",
  "資料テキスト": "Material text",
  "進行中": "In progress",
  "適用先:": "Applies to:",
  "選択中の欄に入力": "Enter text in the selected field",
  "未着手": "Not started",
  "この会話のTodo": "Conversation todos",
  "頻度": "Frequency",
  "chat と thinking は固定予算です。下の実行予算は agent で使用します。":
    "Chat and thinking have fixed budgets. The run budget below applies to agent mode.",
  "Temperature（互換API向け）": "Temperature (compatible APIs)",
  "用途別のアシスタント設定を作成できます。標準のAgentモードは設定を作成せずに利用できます。":
    "Create assistant settings for different tasks. Default agent mode works without additional settings.",
  "日本語": "Japanese",
  "AIに戻す": "Return to AI",
  "最新の画面をクリックして操作できます。入力内容は操作履歴に保存しません。":
    "Click the latest screen to interact. Input is not saved in the action history.",
  "この実行で文脈を圧縮しました ·": "Context was compressed in this run ·",
  "件を要約": "items summarized",
  "古い会話は以下の要約としてモデルに渡しました。元の会話は画面に残っています。":
    "Older messages were sent to the model as this summary. The original conversation remains visible.",
  "秒": "sec",
  "MIX agent にメッセージを送信…": "Message MIX agent…",
  "Webを調べ、出典つきレポートを作成":
    "Research the web and create a cited report",
  "ツール権限: 許可": "Tool permission: allowed",
  "· 確認": "· Ask",
  "· 拒否": "· Deny",
  "· 次回:": "· Next:",
  "MIX agent の回答には誤りが含まれることがあります。重要な情報は確認してください。":
    "MIX agent can make mistakes. Verify important information.",
  "応答の生成に失敗しました": "Failed to generate a response",
  "タイトルと会話内容を検索": "Search titles and conversation content",
  "。選択したモードは実行中に変わりません。":
    ". The selected mode does not change during a run.",
  "計画・バックグラウンド処理・再開・自動Skill学習は agent 専用です。":
    "Planning, background work, resuming, and automatic Skill learning are available in agent mode.",
  "このプリセットではツールを使いません。": "This preset does not use tools.",
  "あと": "remaining",
  "Toolを追加": "Add tool",
  "公式Registryから選ぶだけ。ローカルMCPは専用コンテナで隔離されます。":
    "Choose from the official registry. Local MCP runs in an isolated container.",
  "既定でネットワークなし": "No network by default",
  "名前やサービスで検索": "Search names or services",
  "MCP Registryを検索": "Search MCP Registry",
  "Registryを読み込んでいます": "Loading registry",
  "別の名前やサービス名で検索してください。": "Try another name or service.",
  "Docker隔離": "Docker isolation",
  "Secretは実行時のみ注入": "Secrets injected only at runtime",
  "1行に1ホスト。localhost、private、metadata宛は常に拒否されます。":
    "One host per line. Localhost, private, and metadata destinations are always denied.",
  "暗号化してMCP単位で保存し、コンテナ起動時だけ注入します。":
    "Encrypted per MCP server and injected only when its container starts.",
  "Filesystemテンプレート": "Filesystem template",
  "インストール済み実行ファイル": "Installed executable",
  "OAuthで認証": "Authenticate with OAuth",
  "MCP接続を追加すると、Tool Registryに登録できます。":
    "Add an MCP connection to register it in the Tool Registry.",
  "この記憶に繋がりはまだありません。": "This memory has no connections yet.",
  "想起トレース": "Recall trace",
  "記憶": "Traces",
  "関連エッジ": "Association edges",
  "経過": "Elapsed",
  "停止理由": "Stop reason",
  "指定された上書きは無視されました": "Provided overrides were ignored",
  "該当するTraceはありません。": "No matching traces.",
  "最大hop到達": "Max hops reached",
  "探索終了": "Frontier exhausted",
  "検索予算超過": "Budget exceeded",
  "候補上限": "Candidate limit",
  "関連エッジなし": "No association edges",
  "候補": "Candidates",
  "採用": "Admitted",
  "却下": "Rejected",
  "考慮エッジ": "Edges considered",
  "閾値未満": "Below threshold",
  "展開": "Expanded",
  "関連度": "Relevance",
  "スコア内訳": "Score breakdown",
  "自動設定": "Auto configuration",
  "関連展開": "Association expansion",
  "ランキング方式": "Ranking mode",
  "打ち切り": "Cut-off",
  "リンクから": "Via link",
  "矛盾を解決": "Resolve conflict",
  "信頼度": "Confidence",
  "固定": "Pinned",
  "target が列を持つ行、source がその列が指す Memory。":
    "target is the row carrying the column, source is the memory that column points at.",
  "（列が指す側）": "(the side the column points at)",
  "（列を持つ側）": "(the side carrying the column)",
  "このMemoryの履歴はまだありません。": "This memory has no revisions yet.",
  "復元しても過去の改訂は残ります。":
    "Restoring keeps the revisions it came from.",
  "既定は保存済み側（disputed_by_id の相手）が勝ち、却下した側は superseded になります。両側に改訂が残ります。":
    "By default the already-stored side (the one disputed_by_id names) wins and the rejected side becomes superseded. Both sides keep a revision.",
  "既定どおり採用": "Adopt the default winner",
  "相手を採用": "Adopt the other memory",
  "失効させる": "Expire instead",
  "埋め込み近傍からリンクを張る（既定オフ）":
    "Create links from embedding neighbours (off by default)",
  "しきい値": "Thresholds",
  "JSONをコピー": "Copy JSON",
  "トレースを閉じる": "Close trace",
  "想起プローブ": "Recall probe",
  "想起を実行": "Run recall",
  "回": "times",
  "会話、指示、資料テキストをまとめます。既存の会話はそのまま残ります。":
    "Organize conversations, instructions, and reference text. Existing conversations remain unchanged.",
  "このプロジェクトで新しいチャット": "New chat in this project",
  "貼り付けた資料は、このプロジェクトの会話で参照されます。":
    "Pasted materials are available in this project's conversations.",
  "ProviderのモデルID": "Provider model ID",
  "不明なモデルをAutoで使う場合に設定します。":
    "Set this when using models with unknown capabilities in Auto.",
  "例: 128000": "Example: 128000",
  "モデル一覧と対応機能は自動で取得・確認されます。必要な場合のみ手動で設定してください。":
    "Model lists and capabilities are fetched and checked automatically. Configure manually only when needed.",
  "自動確認:": "Automatic check:",
  "対応機能を再確認": "Recheck capabilities",
  "Providerを追加するとモデルを自動取得します。":
    "Adding a provider fetches its models automatically.",
  "接続を選んでAPI Keyを保存すると、モデル一覧とAuto候補を自動設定します。取得は後も自動で更新されます。":
    "Choose a connection, save an API key, and models plus Auto candidates are configured and kept up to date automatically.",
  "よく使う接続を選んで、チャットを始めましょう。":
    "Pick a popular connection to start chatting.",
  "接続を選ぶ": "Choose a connection",
  "よく使う接続から選ぶか、名前で検索してください。":
    "Pick a popular connection or search by name.",
  "よく使う接続": "Popular connections",
  "その他のProvider": "More providers",
  "選択中:": "Selected:",
  "Providerを変更": "Change provider",
  "API Keyを貼り付けて保存すると、モデルを自動取得します。":
    "Paste your API key and save to fetch models automatically.",
  "接続方式とURLは自動で設定されます。":
    "The connection method and URL are set automatically.",
  "ローカル接続はAPI Key不要です。保存するとモデルを取得します。":
    "Local connections do not need an API key. Saving fetches models.",
  "接続先URLを入力してください。": "Enter the destination URL.",
  "表示名やURLを変更": "Change display name or URL",
  "Providerを追加": "Add provider",
  "API Keyは暗号化して保存され、保存後は再表示されません。":
    "API keys are encrypted and cannot be viewed after saving.",
  "上記を理解し、非公式・自己責任であることに同意します":
    "I understand the above and accept that this is unofficial and at my own risk.",
  "ChatGPT 連携は非公式・自己責任の機能です。同意にチェックしてから保存してください。":
    "The ChatGPT integration is unofficial and at your own risk. Check the consent box before saving.",
  "保存後に ChatGPT のログイン（デバイスコード）を開始します。API Key は使いません。":
    "Saving starts the ChatGPT device-code login. No API key is used.",
  "ChatGPT に接続し、モデルを取得しました。":
    "Connected to ChatGPT and fetched models.",
  "ログアウトしました": "Signed out",
  "Codex CLI の非公開バックエンドを使う連携です。有効にするとプリセットに表示されます。":
    "This integration uses the private backend the Codex CLI uses. Enable it to show the preset.",
  "ChatGPT の使用枠に達しています。":
    "The ChatGPT usage limit has been reached.",
  "サブスク（従量課金なし）": "Subscription (no metered cost)",
  "サブスクリプション（従量課金なし）:": "Subscription (no metered cost):",
  "ChatGPT の認証更新に失敗しました。":
    "Could not refresh the ChatGPT sign-in.",
  "ChatGPT の認証情報を保存できませんでした。":
    "Could not save the ChatGPT credentials.",
  "Providerと取得済みのモデルを削除しますか？ 元に戻せません。":
    "Delete this provider and its fetched models? This cannot be undone.",
  "Providerを削除しました": "Provider deleted",
  "Providerを検索": "Search providers",
  "カスタム以外では選択したプリセットの方式が使用されます。":
    "Non-custom presets use their selected connection method.",
  "OpenAI Responses（従来設定）": "OpenAI Responses (legacy setting)",
  "OpenRouter（従来設定）": "OpenRouter (legacy setting)",
  "Ollama（従来設定）": "Ollama (legacy setting)",
  "LM Studio（従来設定）": "LM Studio (legacy setting)",
  "カスタムとURL未設定のプリセットでは必須です。":
    "Required for custom connections and presets without a URL.",
  "このProvider固有の接続設定です。": "Connection settings for this provider.",
  "Providerへの要求を制限します。0は無制限です。":
    "Limit requests to the provider. Zero means unlimited.",
  "回 / 分": "requests / min",
  "回 / 秒": "requests / sec",
  "Webプッシュ通知": "Web push notifications",
  "このブラウザでは利用できません。HTTPS または localhost で開いてください。":
    "Unavailable in this browser. Open over HTTPS or localhost.",
  "Cron式またはフォーム相当の定期設定で、Agentと会話を自動実行します。":
    "Run agents and conversations automatically with a cron expression or schedule form.",
  "毎時": "Hourly",
  "毎日 09:00": "Daily at 09:00",
  "毎週月曜 09:00": "Mondays at 09:00",
  "Cron式を直接指定": "Enter cron expression",
  "Cron式（分 時 日 月 曜日）":
    "Cron expression (minute hour day month weekday)",
  "ログイン情報と、アカウントの安全性を管理します。":
    "Manage login information and account security.",
  "ログインに使用するユーザー名を変更します。":
    "Change the username used to sign in.",
  "新しいパスワードは12文字以上で設定してください。":
    "Your new password must have at least 12 characters.",
  "変更後、すべての端末からログアウトする":
    "Sign out all devices after changing",
  "この端末以外、またはすべてのログインを終了できます。":
    "Sign out other devices or end all sessions.",
  "直近100件のログイン結果です。接続元IPは保存しますが、この画面には表示しません。":
    "Shows the last 100 login results. Source IP addresses are stored but not shown here.",
  "まだログイン履歴はありません。": "No login history yet.",
  "タスクに合わせてモデルを選択します。": "Choose models for the task.",
  "Autoで使用可能なモデル": "Models available to Auto",
  "選択したモデルから、タスクやCapability、過去の実績に合わせて選びます。":
    "Choose from selected models based on the task, capabilities, and past results.",
  "Auto候補を検索": "Search Auto candidates",
  "件を選択中": "selected",
  "すべて選択": "Select all",
  "すべて解除": "Clear all",
  "Tool結果や残りのタスクを見て、次のモデル呼び出し前に必要な場合だけ切り替えます。":
    "Consider tool results and remaining work, and switch models before the next call only when needed.",
  "Auto実行の再試行回数": "Auto retry count",
  "一時的なProvider障害時に、未使用の候補へ切り替える回数です。":
    "Number of times to switch to an unused candidate after a temporary provider failure.",
  "Autoの最適化方針": "Auto optimization",
  "品質・速度・コストのどれを優先するかを選びます。":
    "Choose whether to prioritize quality, speed, or cost.",
  "バランス": "Balanced",
  "品質優先": "Quality first",
  "速度優先": "Speed first",
  "コスト優先": "Cost first",
  "会話・設定・ファイルを、暗号化して保管します。":
    "Store conversations, settings, and files in an encrypted backup.",
  "復号パスフレーズをなくすと復元できません。バックアップにはAPI Keyの復旧に必要な鍵も含まれます。安全な場所で管理してください。":
    "You cannot restore without the decryption passphrase. The backup includes keys needed to recover API keys. Keep it secure.",
  "復号パスフレーズ": "Decryption passphrase",
  "サービスの設定状態と最近の実行失敗を確認します。会話内容やエラー本文は表示しません。":
    "Review service configuration and recent run failures. Conversation content and error bodies are not shown.",
  "Runnerは認証情報の設定有無を表示します。実際のネットワーク疎通は確認していません。":
    "Runner shows whether credentials are configured. Network connectivity is not checked.",
  "中断（30日）": "Interruptions (30 days)",
  "30分以上停滞": "Stalled for over 30 minutes",
  "直近の失敗・中断はありません。": "No recent failures or interruptions.",
  "監査ログ": "Audit log",
  "対象なし": "No target",
  "監査ログはまだありません。": "No audit events yet.",
  "Runner通信許可先（1行1ドメイン）":
    "Runner allowed destinations (one domain per line)",
  "DNSセキュリティフィルタ": "DNS security filter",
  "AIエージェントの外向きDNSをCloudflareのセキュリティDNS経由にします。遮断されたドメインへの接続は失敗します。":
    "Resolve agent traffic through Cloudflare's security DNS. Connections to blocked domains fail.",
  "使用しない（システムDNS）": "Off (system DNS)",
  "Cloudflare 1.1.1.2（マルウェア・詐欺サイトを遮断）":
    "Cloudflare 1.1.1.2 (blocks malware and phishing)",
  "Cloudflare 1.1.1.3（マルウェア・詐欺・アダルトを遮断）":
    "Cloudflare 1.1.1.3 (blocks malware, phishing, and adult content)",
  "完全一致。サブドメインは別途指定します。未設定なら公開ドメインへの通信を許可します。入力すると指定ドメインだけに制限します。":
    "Exact match. List subdomains separately. Blank allows public domains; otherwise only listed domains are allowed.",
  "API Providerへの接続設定とは別です。Terminal・Browser・MCPの通信に適用します。LAN、localhost、metadata endpointは許可できません。":
    "Separate from AI provider connection settings. Applies to Terminal, Browser, and MCP. LAN, localhost, and metadata endpoints cannot be allowed.",
  "AIの接続、使い方、安全性をここから管理できます。":
    "Manage AI connections, usage, and security here.",
  "いつでも、あなたの使い方に。": "Ready for the way you work.",
  "接続したAIと権限はこの環境だけで管理されます。":
    "Connected AI and permissions are managed in this environment.",
  "直近30日間のモデル利用状況・失敗傾向・回答生成速度を確認できます。保存されるのは集計に必要な最小限の実行結果だけです。":
    "Review model usage, failures, and response speed over the last 30 days. Only the minimal results needed for aggregation are stored.",
  "まだ実行履歴がありません。": "No run history yet.",
  "TPS算出": "TPS calculation",
  "30日": "30 days",
  "% 失敗": "% failed",
  "回中": "of",
  "回成功 /": "successful /",
  "回失敗": "failed",
  "回)": "times)",
  "Docker内のPlaywright ChromiumでWebページを操作します。":
    "Interact with web pages using Playwright Chromium in Docker.",
  "Browserを有効にする": "Enable Browser",
  "Chromium導入状況:": "Chromium installation:",
  "Playwright + Chromium（ヘッドレス）。専用Dockerコンテナからegress proxy経由で通信し、ホスト、Docker Socket、ローカルネットワークにはアクセスできません。":
    "Headless Playwright Chromium runs in a dedicated Docker container through the egress proxy. It cannot access the host, Docker socket, or local network.",
  "要素のクリック・入力・ページ読み込みを待つ上限です。3〜60秒。":
    "Maximum wait for clicks, input, and page loads: 3–60 seconds.",
  "Webサイトへ渡す仮想ブラウザの表示領域です。":
    "Virtual browser viewport exposed to websites.",
  "User-Agent（任意）": "User-Agent (optional)",
  "空欄ならChromium標準のUser-Agentを使います。":
    "Blank uses the default Chromium User-Agent.",
  "帯域を抑え、テキスト中心の確認を速くします。":
    "Use less bandwidth and speed up text-focused browsing.",
  "ダウンロード、Service Worker、HTTP(S)以外のURLは無効です。Cookieやページ状態はRunnerの再起動・設定変更時に破棄され、バックアップにも含まれません。":
    "Downloads, Service Workers, and non-HTTP(S) URLs are disabled. Cookies and page state are cleared on Runner restart or settings changes and are excluded from backups.",
  "Web検索の有効化、検索バックエンド、取得する結果数を設定します。":
    "Configure web search, its backend, and number of results.",
  "Web検索を有効にする": "Enable web search",
  "DDGS（APIキー不要）": "DDGS (no API key)",
  "SearXNG（自ホスト・キー不要）": "SearXNG (self-hosted, no key)",
  "公開HTTPSエンドポイントを指定します（例 https://searxng.example.com）。":
    "Enter a public HTTPS endpoint (for example, https://searxng.example.com).",
  "目的、前提、手順、確認方法を簡潔に記載":
    "Briefly describe the goal, prerequisites, steps, and checks",
  "AIが使える能力と、実行時の確認方法を管理します。":
    "Manage AI capabilities and how they are checked at runtime.",
  "Terminalは専用workspace全体を操作できます。ホスト・Docker Socketへのアクセスは提供しません。":
    "Terminal can work across its dedicated workspace. It has no host or Docker socket access.",
  "Agentごとに設定を保存します。標準Agentは個別Agentを選ばない会話に適用されます。":
    "Settings are saved per agent. The default agent applies when no specific agent is selected.",
  "Toolごとの権限": "Permissions by tool",
  "一時モード: Run終了後にMIX側の会話・回答・送信した添付を削除します。選択した添付は送信前にアップロードされます。Toolは":
    "Temporary mode: MIX deletes the conversation, answer, and sent attachments after the run. Selected attachments are uploaded before sending. Tools are",
  "あなた": "You",
  "ブラウザを手動操作中": "Waiting for manual browser action",
  "操作の承認を待っています": "Waiting for approval",
  "処理しています…": "Working…",
  " · 残り ": " · remaining ",
  "結果不明の操作は再実行しません。外部状態を確認してから続けてください。":
    "Actions with unknown results will not be repeated. Check the external state before continuing.",
  "許可中（外部への送信や副作用が残る場合があります）":
    "enabled (external transmission or side effects may persist)",
  "検索、整理、アーカイブ、共有を行えます。":
    "Search, organize, archive, and share conversations.",
  "保管した会話です。": "Archived conversations.",
  "30日後に関連データと添付を含めて完全に削除されます。":
    "Permanently deleted with associated data and attachments after 30 days.",
  "この会話を完全に削除します。元に戻せません。":
    "Permanently delete this conversation? This cannot be undone.",
  "会話をごみ箱へ移動しますか？": "Move this conversation to Trash?",
  "書き出しに失敗しました": "Export failed",
  "フォルダを削除しますか？ 会話は未分類に戻ります。":
    "Delete this folder? Its conversations will become uncategorized.",
  "ピン留め · ": "Pinned · ",
  "このSkillを削除しますか？履歴から復元できます。":
    "Delete this Skill? You can restore it from history.",
  "プロジェクトを削除しますか？ 会話は残ります。":
    "Delete this project? Its conversations will remain.",
  "定期実行を削除しますか？": "Delete this scheduled run?",
  "有効化": "Enable",
  "ブラウザ設定で通知を許可してください":
    "Allow notifications in your browser settings",
  "通知設定に失敗しました": "Could not configure notifications",
  "操作できませんでした": "Action failed",
  "新しいパスワードが一致しません": "New passwords do not match",
  "パスワードを変更しました": "Password changed",
  "ユーザー名を変更しました": "Username changed",
  "ほかのログインをすべて終了しました": "Other sessions signed out",
  "あなたは親切で正確なアシスタントです。":
    "You are a helpful and accurate assistant.",
  "再利用可能な手順": "Reusable procedure",
  "成果物": "Artifacts",
  "停止待ち…": "Waiting to stop…",
  "一時停止して操作": "Pause for manual action",
  "手動操作": "Manual action",
  "手動操作の終了後、待機中の操作を許可または拒否してください。":
    "After manual action, allow or deny the pending operation.",
  "会話の文脈に合わせて答え、必要な調査や小さな作業を進めます。":
    "Answer in context and perform necessary research or small tasks.",
  "前提・別案・見落としを深く検討し、重要な結論を確認してから答えます。":
    "Consider assumptions, alternatives, and omissions, then verify key conclusions before answering.",
  "計画・実行・検証・修正を繰り返し、成果を確認できた場合に完了します。":
    "Plan, act, verify, and revise until the result is confirmed.",
  "通常推論で thinking を実行します。Provider固有の思考設定は送信しません。":
    "Thinking uses ordinary inference. Provider-specific reasoning settings are not sent.",
  "思考制御は未対応・未確認のため、思考設定を送信しません。":
    "Reasoning control is unsupported or unverified, so no reasoning settings are sent.",
  "Tool Callingは未確認です。初回に安全な互換性確認を行い、確認できるまではツールなしで実行します。":
    "Tool Calling has not been verified. A safe compatibility check runs first; tools remain off until confirmed.",
  "このモデルはTool Calling非対応のため、ツールなしで実行します。":
    "This model does not support Tool Calling, so it runs without tools.",
  "検索・作成・実行にはモデルのTool Calling対応確認が必要です。":
    "Search, creation, and execution require verified Tool Calling support.",
  "説明はありません": "No description",
  "導入済み": "Installed",
  "内容を確認": "Review details",
  "リクエスト単位で接続": "Connect per request",
  "専用Dockerコンテナ": "Dedicated Docker container",
  "必須": "Required",
  "任意": "Optional",
  "切断済み": "Disconnected",
  "関連": "Related",
  "Context不明": "Unknown context",
  "手動設定。空欄にして保存すると、API取得値に戻します。":
    "Manual setting. Save it blank to restore the value from the API.",
  "models.devから補完されています。": "Provided by models.dev.",
  "Provider APIから取得しています。": "Retrieved from the provider API.",
  "未設定のモデルは、安全のためAutoの候補から除外されます。":
    "Unconfigured models are excluded from Auto for safety.",
  "未実施": "Not checked",
  "空欄なら現在のKeyを保持します。": "Leave blank to keep the current key.",
  "API Key 保存済み": "API key saved",
  "API Key なし": "No API key",
  "このブラウザの通知を停止": "Disable notifications in this browser",
  "このブラウザで通知を有効化": "Enable notifications in this browser",
  "この端末も含め、すべての端末で再ログインが必要になります。":
    "All devices, including this one, will need to sign in again.",
  "この端末以外のログインを終了します。": "Sign out sessions on other devices.",
  "ログイン成功": "Login succeeded",
  "ログイン失敗": "Login failed",
  "すべて表示": "Show all",
  "選択済みのみ": "Selected only",
  "Context Window未設定": "Context window not set",
  "診断情報を確認しています…": "Checking diagnostics…",
  "診断情報を取得できませんでした。": "Could not load diagnostics.",
  "確認が必要な項目があります": "Some items need attention",
  "設定上の問題は見つかりませんでした": "No configuration issues found",
  "中断": "Interrupted",
  "準備完了": "Ready",
  "Chromiumを導入しています。": "Installing Chromium.",
  "Chromiumは専用ボリュームに保存されます。":
    "Chromium is stored in a dedicated volume.",
  "Chromiumをインストールしています": "Installing Chromium",
  "バックグラウンドで続行します。完了すると通知します。":
    "It continues in the background. You'll be notified when it finishes.",
  "Chromiumのインストールが完了しました": "Chromium installation finished",
  "ブラウザ機能を利用できます。": "The Browser tool is ready to use.",
  "Chromiumのインストールに失敗しました": "Chromium installation failed",
  "設定画面から再試行できます。": "You can retry from Settings.",
  "インストール中…": "Installing…",
  "Browserのみ再試行": "Retry Browser only",
  "Browserを導入": "Install Browser",
  "保存済み。空欄なら現在のキーを保持します。":
    "Saved. Leave blank to keep the current key.",
  "Brave Search選択時はAPIキーが必要です。":
    "Brave Search requires an API key.",
  "Tavily選択時はAPIキーが必要です。": "Tavily requires an API key.",
  "Exa選択時はAPIキーが必要です。": "Exa requires an API key.",
  "Serper選択時はAPIキーが必要です。": "Serper requires an API key.",
  "説明なし": "No description",
  "Agentが保存": "Saved by agent",
  "手動で保存": "Saved manually",
  "組み込み": "Built in",
  "保存しています…": "Saving…",
  "利用できるモデルがありません": "No models available",
  "モデルを設定": "Configure models",
  "この送信ではMemoryを使いません。Run終了後に会話・回答・送信した添付を削除します":
    "Memory is off for this message. The conversation, answer, and sent attachments are deleted after the run.",
  "Toolの外部送信や副作用は残る場合があります":
    "Tool transmissions and side effects may persist.",
  "エラーが発生しました": "An error occurred",
  "予期しないエラーが発生しました。以下のボタンで再読み込みしてください。":
    "An unexpected error occurred. Reload using the button below.",
  "結果不明": "Unknown result",
  "データベース": "Database",
  "実行Runner": "Execution Runner",
  "MCP管理サービス": "MCP manager",
  "Browser導入": "Browser installation",
  "設定済み（接続未確認）": "Configured (connection unverified)",
  "利用可能": "Available",
  "導入中": "Installing",
  "未導入": "Not installed",
  "状態不明": "Unknown status",
  "確認なしで実行できます": "Can run without confirmation",
  "毎回確認": "Ask every time",
  "実行前にあなたへ確認します": "Ask you before running",
  "使用しない": "Do not use",
  "AgentはこのToolを実行できません": "The agent cannot run this tool",
  "一括設定": "Bulk settings",
  "表示中のToolへ適用します。Agentごとに保存されます。":
    "Applies to the tools shown, per agent.",
  "Toolを絞り込む": "Filter tools",
  "名前や説明で検索": "Search by name or description",
  "Toolカテゴリ": "Tool categories",
  "許可": "Allowed",
  "標準:": "Default:",
  "条件に一致するToolはありません。": "No tools match your filters.",
  "読み取り専用の組み込みToolは確認なしで実行されます。ファイル変更・Terminal・Memory/Skill保存などの変更を伴うToolは既定で「毎回確認」です。":
    "Read-only built-in tools run without confirmation. Tools that change state — file writes, Terminal, Memory/Skill saves — ask every time by default.",
  "Web検索・取得": "Web search & fetch",
  "カスタム": "Custom",
  "読み取り中心": "Mostly read-only",
  "外部サービス": "External service",
  "変更を伴う": "Makes changes",
  "接続済みのAIサービス": "Connected AI services",
  "会話で使うモデル": "Models used in conversations",
  "記憶の形成・想起・管理": "Memory formation, recall, and management",
  "Agentの実行権限": "Agent execution permissions",
  "Webページの操作と許可先": "Web page interaction and allowed destinations",
  "検索サービスと結果数": "Search service and result count",
  "外部サービスとの接続": "External service connections",
  "認証とログイン履歴": "Authentication and login history",
  "データを安全に保管": "Store data securely",
  "モデルの成功率と失敗傾向": "Model success rates and failures",
  "サービス状態と最近の失敗": "Service status and recent failures",
  "画像": "Image",
  "表計算": "Spreadsheet",
  "拡大したブラウザ画面": "Expanded browser view",
  "未確認": "Unverified",
  "タイムアウト": "Timeout",
  "レート制限": "Rate limit",
  "Provider障害": "Provider failure",
  "Context不足": "Insufficient context",
  "Tool対応": "Tool support",
  "認証": "Authentication",
  "未検出": "None detected",
  "その他": "Other",
  "ページが見つかりません": "Page not found",
  "チャット名を変更": "Rename chat",
  "チャットを削除": "Delete chat",
  "このチャットをごみ箱へ移動しますか？": "Move this chat to Trash?",
  '例: {"headers":{"Authorization":"Bearer ..."}} または {"env":{"TOKEN":"..."}}':
    'Example: {"headers":{"Authorization":"Bearer ..."}} or {"env":{"TOKEN":"..."}}',
  "Chromiumを更新": "Update Chromium",
  "現在のPlaywrightに対応する版を再導入します。新しい版にはDockerイメージの更新が必要です。":
    "Reinstall a version supported by the current Playwright. A newer version requires a Docker image update.",
  "コード": "Code",
  "導入しました。接続確認は導入済み一覧から再実行できます。":
    "Installed. You can test the connection again from the installed list.",
  "外部通信を許可しません（推奨）": "No external network access (recommended)",
  "指定ドメインのみ": "Listed domains only",
  "必要な接続先だけを許可します": "Allow only required destinations",
  "公開Web": "Public web",
  "公開IPのHTTP/HTTPSを許可します": "Allow HTTP/HTTPS to public IP addresses",
  "パッケージを導入しました。接続・Tool取得を実行してください。":
    "Package installed. Test the connection and fetch tools.",
  "接続・Tool取得": "Connect and fetch tools",
  "切断": "Disconnect",
  "件のToolを確認しました": "tools verified",
  "切断しました": "Disconnected",
  "更新を確認しました": "Update checked",
  "基本設定": "Basics",
  "ツールと連携": "Tools & integrations",
  "セキュリティとデータ": "Security & data",
  "運用": "Operations",
  "通信とネットワーク": "Network",
  "記憶を管理": "Manage memory",
  "自動選択の候補と再試行": "Auto-selection candidates and retries",
  "表示テーマ・言語・既定モデル": "Appearance, language, and default model",
  "Runnerの通信許可先": "Allowed destinations for Runner",
  "操作と許可先": "Control and allowed destinations",
  "検索の設定": "Search settings",
  "表示・既定モデル": "Appearance & default model",
  "制限なし": "Unrestricted",
  "変更・確認": "Change & review",
  "作成・復元": "Create & restore",
  "状態を確認": "Check status",
  "Terminal・Browser・MCPが接続できる宛先を制限します。":
    "Restrict the destinations Terminal, Browser, and MCP can reach.",
  "表示テーマ・表示言語と、会話で使う既定モデルを設定します。":
    "Set appearance, display language, and the default model used in conversations.",
  "外部サービスへの通信許可先は「通信とネットワーク」で設定します。":
    "Allowed destinations for external services are set in Network.",
  "通信許可先は": "Allowed destinations are set in ",
  "で設定します。未設定なら公開ドメインへの通信を許可します。":
    ". If unset, public domains are allowed.",
  "使用量": "Usage",
  "トークン使用量と概算コスト": "Token usage and estimated cost",
  "モデルごとのトークン使用量と、設定した単価に基づく概算コストを確認できます。保存されるのは集計に必要な最小限の記録だけです。":
    "Review per-model token usage and estimated cost from your configured prices. Only the minimal records needed for aggregation are stored.",
  "日": "d",
  "まだ使用履歴がありません。": "No usage history yet.",
  "概算コスト": "Estimated cost",
  "入力Token": "Input tokens",
  "出力Token": "Output tokens",
  "合計Token": "Total tokens",
  "リクエスト": "Requests",
  "出力": "Output",
  "キャッシュ": "Cached",
  "キャッシュヒット率": "Cache hit rate",
  "合計": "Total",
  "単価:": "Price:",
  "価格未設定": "No price",
  "価格未設定でコスト集計外のリクエスト:":
    "Requests excluded from cost (no price):",
  "Providerがusageを返さず推定した件数:":
    "Requests with estimated tokens (provider returned no usage):",
  "日別のトークン使用量": "Daily token usage",
  "モデル別の使用量": "Usage by model",
  "Provider別の使用量": "Usage by provider",
  "並び替え": "Sort",
  "トークン順": "By tokens",
  "コスト順": "By cost",
  "リクエスト順": "By requests",
  "CSVをダウンロード": "Download CSV",
  "手動設定": "Manual",
  "本文へスキップ": "Skip to content",
  "最新のメッセージへ": "Jump to the latest message",
  "ごみ箱へ移動": "Move to trash",
  "会話を完全に削除": "Delete conversation permanently",
  "完全に削除": "Delete permanently",
  "フォルダを削除": "Delete folder",
  "アップロード中…": "Uploading…",
  "20MBを超えています": "is larger than 20 MB",
  "セッションの有効期限が切れました。": "Your session expired.",
  "入力中の内容は保存されています。再ログインすると元の画面に戻ります。":
    "Your draft is saved. Sign in again to return to this screen.",
  "Providerを削除": "Delete provider",
  "Skillを削除": "Delete Skill",
  "定期実行を削除": "Delete scheduled run",
  "Welcome to MIX agent": "Welcome to MIX agent",
  "あなたの指示に従ってコードを書いたり、Webを調べたりする自律型AIエージェントです。設定はたったの数ステップで終わります。":
    "An autonomous agent that writes code and researches the web on your instructions. Setup takes just a few steps.",
  "AIエージェントを始めましょう": "Let's set up your AI agent",
  "初期設定はすぐに完了します。後から設定画面でいつでも変更可能です。":
    "Setup takes only a moment. You can change everything later in Settings.",
  "高速な応答": "Fast responses",
  "安全な実行環境": "Safe sandbox",
  "Webアクセス": "Web access",
  "AIモデルの接続": "Connect an AI model",
  "利用するAIプロバイダを選択し、APIキーを入力してください。":
    "Choose the AI provider you use and enter its API key.",
  "ブラウザ機能の準備": "Prepare the browser",
  "AIがウェブを検索したり、ページを読んだりできるようにしますか？":
    "Let the agent search the web and read pages?",
  "すべての設定が終わりました！": "All set!",
  "さあ、始めましょう！": "Let's get started!",
  "セットアップが完了していません": "Setup is not complete",
  "AI Providerの接続など、残りの設定を完了するとチャットを始められます。":
    "Finish the remaining setup, such as connecting an AI provider, to start chatting.",
  "セットアップを続ける": "Continue setup",
  "「あとで設定する」を選ぶとセットアップは未完了のままです。ホームに案内が表示され、いつでもここへ戻れます。":
    "If you choose “Set up later”, setup stays incomplete. A prompt appears on the home screen and you can return here at any time.",
  "AI Providerが接続されていません。チャットを始めるにはProviderを接続してください。":
    "No AI provider is connected. Connect a provider to start chatting.",
  "利用できるモデルがありません。Providerを接続してモデルを取得してください。":
    "No models are available. Connect a provider and fetch its models.",
  "Providerを接続": "Connect provider",
  "先にAI Providerを接続してください。": "Connect an AI provider first.",
  "先にモデルを取得してください。": "Fetch models first.",
  "パスワード（確認）": "Confirm password",
  "パスワードが一致しません": "Passwords do not match",
  "パスワードを表示": "Show password",
  "パスワードを隠す": "Hide password",
  "パス": "Path",
  "変更前": "Before",
  "変更後": "After",
  "内容": "Content",
  "以前のメッセージを表示": "Show earlier messages",
  "常に許可の範囲": "Scope remembered by “Always allow”",
  "内容を理解しました。この操作を実行します。":
    "I understand. Run this operation.",
  "変更を伴う操作は「常に許可」に保存できません。実行のたびに確認します。":
    "State-changing operations cannot be remembered with “Always allow”. You will be asked every time.",
  "プロジェクトはまだありません。": "No projects yet.",
  "記憶を忘れる": "Forget memory",
  "この記憶を削除しますか？ 元に戻せません。":
    "Delete this memory? This cannot be undone.",
  "記憶を削除しました": "Memory deleted",
  "記憶を削除できませんでした": "Could not delete memory",
  "定期実行を開始しました": "Scheduled run started",
  "定期実行を有効にしました": "Scheduled run enabled",
  "定期実行を停止しました": "Scheduled run paused",
  "定期実行を削除しました": "Scheduled run deleted",
  "定期実行の操作に失敗しました": "Scheduled run action failed",
  "スキップ": "Skip",
  "再開ポイント": "Resume point",
  "途中再開ポイントから再開": "Resume from the latest checkpoint",
  "最初から再開": "Restart from the beginning",
  "Tool Call": "Tool call",
  "実行予算の上限に近づいています": "Approaching the run budget limit",
  "経過時間": "Elapsed",
  "延長回数": "Extensions",
  "このまま続けると停止します。予算を延長しますか?":
    "Continuing will stop the run. Extend the budget?",
  "このまま停止": "Stop here",
  "停滞シグナル": "Stagnation signal",
  "延長": "Extend",
  "Enterで送信 / Shift+Enterで改行":
    "Enter to send / Shift+Enter for a new line",
  "Todo": "Todo",
  "自動記憶": "Auto memory",
  "回答後にユーザー facts を自動抽出する":
    "Extract user facts automatically after each answer",
  "記憶を検索": "Search memories",
  "例: 日本語 / Postgres": "e.g. Japanese / Postgres",
  "覚える": "Remember",
  "保存された記憶": "Saved memories",
  "クエリを入力して一致を確認": "Enter a query to check matches",
  "例: 日本語": "e.g. Japanese",
  "記憶を追加": "Add memory",
  "記憶を編集": "Edit memory",
  "暗号化バックアップを作成しました": "Encrypted backup created",
  "Skillを取り込みました": "Skill imported",
  "Agent Skillを取り込む": "Import an Agent Skill",
  "SKILL.mdを貼り付け": "Paste a SKILL.md",
  "またはzipをアップロード": "or upload a zip",
  "scripts・references・assetsは保存のみで実行しません。":
    "scripts, references and assets are stored but never executed.",
  "取り込む": "Import",
  "サーバーディレクトリから取り込みました":
    "Imported from the server directory",
  "サーバーディレクトリから取込": "Import from the server directory",
  "バイナリ（表示のみ）": "Binary (view only)",
  "バイナリファイルは表示できません。": "Binary files cannot be displayed.",
  "通知": "Notifications",
  "思考の深さ": "Reasoning depth",
  "思考の深さ:": "Reasoning depth:",
  "（現在は通常推論で実行）": "(currently running with ordinary inference)",
  "（今回のみ上書き）": "(one-time override for this message)",
  "思考の深さ（thinking用）": "Reasoning depth (for thinking)",
  "thinkingモードの推論量。未設定はモデル既定（OpenAI系はmedium等）を使用します。":
    "Inference amount for thinking mode. Unset uses the model default (medium for OpenAI, etc.).",
  "未設定（モデル既定）": "Unset (model default)",
  "アシスタント既定": "Assistant default",
  "ピン留めする": "Pin",
  "メッセージをコピー": "Copy message",
  "操作に失敗しました": "Operation failed",
  "名前を変更しました": "Renamed",
  "ごみ箱へ移動しました": "Moved to Trash",
  "それ以前": "Older",
  "以前の会話を読み込む": "Load older conversations",
  "一般で変更": "Change in General",
  "権限を一括変更": "Bulk change permissions",
  "「{label}」を表示中の {count} 件のToolに一括適用しますか？":
    "Apply “{label}” to the {count} tools currently shown?",
  "適用": "Apply",
  "再開の確認": "Confirm resume",
  "MCP接続を削除": "Remove MCP connection",
  "このMCP接続を削除しますか？": "Remove this MCP connection?",
  "データvolumeも削除しますか？": "Delete the data volume too?",
  "「データも削除」を選ぶと復旧できません。「接続だけ削除」を選ぶとデータを保持します。{volume}":
    "“Delete data too” cannot be undone. “Remove connection only” keeps the data.{volume}",
  "データも削除": "Delete data too",
  "接続だけ削除": "Remove connection only",
  "プロジェクトを作成しました": "Project created",
  "指示を保存しました": "Instructions saved",
  "資料を追加しました": "Material added",
  "ローカルLLM": "Local LLM",
  "クラウドAPI": "Cloud API",
  "接続先URL": "Endpoint URL",
  "接続して次へ": "Connect and continue",
  "Docker版では host.docker.internal 経由でホストのローカルLLMに接続します。":
    "The Docker edition reaches a local LLM on the host through host.docker.internal.",
  "ローカルLLMはAPIキー不要です。接続後、モデル一覧を自動取得します。":
    "Local LLMs need no API key. The model list is fetched automatically after connecting.",
  "会話の操作": "Conversation actions",
  "エラーの詳細": "Error details",
  "出力 {tokens} tokens / 生成 {ms}ms": "Generated {tokens} tokens in {ms} ms",
  "{title}のメニュー": "Menu for {title}",
  "{title}をピン留め": "Pin {title}",
  "{title}のピン留めを解除": "Unpin {title}",
  "{title}のフォルダ": "Folder for {title}",
  "{title}のプロジェクト": "Project for {title}",
  "{title}をアーカイブ": "Archive {title}",
  "{title}を書き出し": "Export {title}",
  "{title}をごみ箱へ移動": "Move {title} to Trash",
  "{title}を復元": "Restore {title}",
  "{title}をアーカイブから戻す": "Restore {title} from archive",
  "{title}を完全削除": "Delete {title} permanently",
  "{name}フォルダを削除": "Delete folder {name}",
};

export function t(
  value: string,
  vars?: Record<string, string | number>,
): string {
  const rendered = language === "en" ? (en[value] ?? value) : value;
  if (!vars) return rendered;
  let out = rendered;
  for (const [name, replacement] of Object.entries(vars)) {
    out = out.split(`{${name}}`).join(String(replacement));
  }
  return out;
}

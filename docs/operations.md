# 運用

## 起動・停止・ログ

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 app
docker compose stop
```

`docker compose down -v` は永続データを削除するため通常の停止には使わないでください。

Docker初回起動時のinitがDBパスワード、内部トークン、暗号鍵を生成します。既存の値は上書きしません。Runnerはread-only filesystem、非root、Capability削除、メモリ/CPU/PID上限で起動します。

### 構造化ログ

既定は従来どおり人が読むテキスト形式です。ログ収集基盤へ渡す場合は `MIX_LOG_FORMAT=json` を設定すると、1行1オブジェクトのJSON（`ts` / `level` / `logger` / `message` と、呼び出し側が付けた `request_id` などの追加フィールド）になります。

```sh
MIX_LOG_FORMAT=json docker compose up -d
```

`request_id` はレスポンスの `X-Request-ID` と一致するため、ユーザーから報告されたIDで該当リクエストを検索できます。

`db` と `x-restricted` を使う各コンテナのログは、Docker の `json-file` ドライバで 10 MiB × 3 ファイルに制限しています。長期保存が必要な場合はこの上限を上げず、外部のログ収集基盤へ転送してください。

## ヘルスチェックとメトリクス

Compose の `app` には `/live` を使う healthcheck があります。`/live` はDBに触れないため、DBが一時的に落ちてもアプリを再起動しません。DB接続まで含めた準備確認は `/health` を使ってください。

`/metrics` は Prometheus 形式のプロセス内カウンタを返します（HTTPメソッド・ルートテンプレート・ステータス別の件数、レイテンシの summary、稼働時間）。ラベルは `GET /api/v1/runs` のようにルート単位へ丸めるため、Run IDや任意の404パスがそのままラベルになることはありません。`METRICS_TOKEN` が未設定の場合、`/metrics` は loopback とプライベートネットワークからのアクセスにのみ応答し、それ以外は404を返します。外部のPrometheusから直接取得する場合は `METRICS_TOKEN` を設定して `Authorization: Bearer <token>` を要求するか、LAN内に閉じた scrape 経路を用意してください。`MIX_METRICS_PUBLIC=1` を設定すると従来どおり無認証で全クライアントへ公開されます（非推奨）。複数workerで動かす場合、カウンタはプロセスごとに分かれる点に注意してください。

Reverse Proxy 配下では、アプリから見た TCP ピアは Proxy のアドレスです。`MIX_TRUSTED_PROXIES` にその Proxy の IP/CIDR（例: `172.16.0.0/12`）を設定すると、その Proxy から届いた `X-Forwarded-For` だけを使って `/metrics` の公開判定とログイン試行制限のクライアントIPを解決します。未設定時の信頼対象は loopback（`127.0.0.1,::1`）のみで、それ以外のクライアントが送った `X-Forwarded-For` は無視されます。Proxy のアドレスを誤って広く指定するとIP偽装を許すため、必要なサブネットだけを指定してください。

`mcp-manager` はホストのDocker Socketを直接マウントしません。`docker-socket-proxy` 経由でコンテナ・ボリューム・ネットワーク・イメージのAPIだけを許可し、build/swarm/secrets等の管理APIを減らしています。ただしMCPの導入にはコンテナ作成APIが必要で、managerが侵害された場合の影響は依然として大きいため、信頼できるネットワーク（`mcp` internal network）に限定しています。

## Browser Runtimeの更新

Browser Toolは専用RunnerのPlaywright Chromiumを使います。依存関係の更新候補はDependabotが毎週作成します。更新を取り込んだら、通常どおり `docker compose up -d --build` でexecution-runnerを再ビルドしてください。これによりPlaywrightと対応するChromium shellも一緒に更新されます。

実行中のRunnerがインターネットから自己更新したり、ホストのDocker Socketを操作したりすることはありません。更新はレビュー可能な依存関係変更とDockerイメージ再ビルドに限定します。

アプリDBはCompose内のPostgreSQL専用です。DBポートはホストへ公開せず、アプリはDBのhealthcheckとAlembic migration完了後に起動します。テストは `docker compose --profile test run --rm test`、画面確認は `docker compose --profile preview up --build preview` を使い、それぞれ使い捨てPostgreSQLを使用します。

### 外部イメージのセキュリティ更新

`compose.yaml` で直接pullする `db` / `db-backup` / `init` / `docker-socket-proxy` は、メジャーだけ固定したフローティングタグ（`postgres:17-bookworm`、`python:3.12-slim-bookworm`、`tecnativa/docker-socket-proxy:0.3`）を使っています。`docker compose pull` でPostgreSQLやDebianのセキュリティ修正をMIX-agentのリリース待ちなしに取り込めます。メジャー更新（PostgreSQL 18、Python 3.13など）はデータ移行や互換性確認が必要なため、レビュー済みの変更として手動で行います。ビルドしてGHCRから配布する `app` 系イメージは `deploy/docker/Dockerfile` でdigest固定のまま再現性を優先し、Dependabotの週次更新で追従します。

## 通信許可（Egress）

`policy.json` は許可ドメインの一覧だけでなく `mode` を持ちます。`public_web` は公開ホストへの接続を許可し、`restricted` は `allowed_domains` との完全一致のみ、`none` は全拒否です。初期状態は `public_web`（`allowed_domains: []`）で、設定画面で許可ドメインを1件以上登録すると `restricted` に切り替わります。`allowed_domains` が空の `restricted` は「全拒否」であり、意図的に許可を外した状態と壊れたポリシーを取り違えません。古い `mode` の無いファイルは従来どおり（空 = `public_web`、非空 = `restricted`）解釈されますが、起動ログに推測した mode が警告として出ます。

Private IP・link-local・cloud metadata 宛の接続は mode に関係なく拒否されます。

### DNSセキュリティフィルタ

設定 → 通信とネットワーク → 「DNSセキュリティフィルタ」で、AIエージェントの外向き名前解決をCloudflareのフィルタリングDNS（DNS over HTTPS）に切り替えられます。

- **使用しない（システムDNS）**: 従来どおりホスト／コンテナのリゾルバを使います。
- **Cloudflare 1.1.1.2**: マルウェアとフィッシング（詐欺サイト）を遮断します。
- **Cloudflare 1.1.1.3**: 上記に加えてアダルトコンテンツを遮断します。

設定は `policy.json` の `dns.filter` に保存され、appと`egress-proxy`の両方が同じファイルを読みます。変更は再起動なしで次の名前解決から反映されます。Compose構成では`egress-proxy`に`MIX_DNS_POLICY_FILE=/policy/policy.json`を渡しています。独自構成でも同じ値を設定してください。フィルタはCloudflareのDoHエンドポイント（`security.cloudflare-dns.com` / `family.cloudflare-dns.com`）へHTTPSで問い合わせ、遮断されたホストは`0.0.0.0`または`::`として扱うため、接続前に拒否されます。appと`egress-proxy`はCloudflareのDoHエンドポイントへ直接HTTPS接続できる必要があります。DNSフィルタは名前解決の段階での防御であり、許可ドメイン制限（`mode` / `allowed_domains`）と併用してください。

DNSフィルタを有効にした状態で解決に失敗した場合、その接続は許可されません（システムDNSへフォールバックしません）。遮断された場合、Tool結果には `dns_blocked` と理由（ドメイン名と適用中のフィルタ）が入り、AIエージェントに「同じURLを再試行せず別の情報源を使う」よう伝わります。Browserの `browser_open` も移動前に同じ判定を行うため、遮断理由が移動エラーではなくToolエラーとして返ります。

MCP サーバーごとの `source policy`（MCP 管理画面の Network capability）は、上記のグローバル `policy.json` より優先されます。これは設計上の仕様です。たとえば管理者が `restricted` に登録したドメイン以外へ、ある MCP にのみ `public_web` を許可できます。グローバル設定は「全サービス共通の既定値」であり上限ではありません。意図せず広い通信を許可しないよう、MCP の capability は個別にレビューしてください（`tests/security/test_proxy_policy.py` がこの優先順位を固定しています）。

## ChatGPT（Codex 使用枠）連携 — 非公式・自己責任

> **警告**: この連携は OpenAI の公式 API ではなく、Codex CLI が利用する非公開
> バックエンドを呼び出す **非公式機能** です。OpenAI の利用規約・アカウント制限に
> 抵触する可能性、仕様変更や予告なき停止のリスクがあります。利用は **自己責任**
> で行ってください。MIX-agent は動作・継続利用・アカウント状態を保証しません。
> 既定では無効で、Provider 追加時に同意チェックをした場合だけ有効になります。
> 通常の API キー Provider はそのまま利用できます。

設定 → AI Providers → 「ChatGPT (Codex 使用枠)」を選び、注意書きに同意して保存すると、
デバイスコード方式のログインが始まります。表示された URL とワンタイムコードで
ChatGPT にサインインすると、モデル一覧と 5 時間 / 週次の使用枠が表示されます。

- 認証情報は既存の暗号化 Secret ストアにのみ保存されます。
- ログアウトは Provider の「ログアウト」から行い、リモートのトークンも失効させます。
- `originator` は既定で `mix_agent` です。接続が拒否される場合のみ、自己責任で
  `MIX_CODEX_ORIGINATOR` を設定してください（Codex CLI の値を指定すると
  クライアントを偽装することになります）。
- 使用量エンドポイントは 60 秒キャッシュします。連打しないでください。

## APIキー Provider の使用量（OpenCode Go / OpenCode Zen / OpenRouter）

ChatGPT 以外にも、API キーで使用枠を取得できる Provider は AI Providers 画面に
使用量カードを表示します（60 秒キャッシュ、失敗時は直前の値を保持）。

- **OpenCode Go / OpenCode Zen**: 設定した Base URL から `/usage` を導出して
  `Authorization: Bearer <APIキー>` で取得し、rolling / weekly / monthly の
  `percent` と `resetsAt` を使用枠として表示します。Go は Zen 系ゲートウェイの
  公開使用量 API を利用します。Zen の usage は仕様変更・提供条件が変わる可能性が
  あるため、401/403/404 などで取得できない場合はカードにエラーを表示します。
- **OpenRouter**: `GET /api/v1/key`（キー上限・日次/週次/月次の使用額）と
  `GET /api/v1/credits`（アカウント残高）を取得し、金額（USD）で表示します。
- エラーコードは `provider.quota_auth_failed`（403）、
  `provider.quota_rate_limited`（429）、`provider.quota_unavailable`（422）、
  `provider.quota_failed`（502）です。認証失敗を 401 にしないのは、Web UI が
  `/auth/login` 以外の 401 をセッション切れとしてログアウトするためです。
  非対応 Provider に `GET /api/v1/providers/{key}/quota` を呼ぶと 422 に
  なります。
- 使用量取得は 60 秒キャッシュし、レート制限・一時失敗（`quota_rate_limited` /
  `quota_failed`）は 20 秒のネガティブキャッシュで連続アクセス時の再試行増幅を
  抑えます。強制更新（`POST /providers/{key}/quota/refresh`）は両方を無視します。
  Docker 版（Python）と Desktop 版（Rust）は同じ TTL を定数として持ち、
  `scripts/check-quota-parity.py` が欠落・差分を検出します。
- 利用統計（設定 ▸ 使用量 / `GET /api/v1/settings/usage`）では、トークン数と
  概算コストをモデル・Provider 別に集計します。カタログでサブスクリプション
  扱いのプリセット（ChatGPT と OpenCode Go。OpenCode Zen と OpenRouter は
  従量課金）は API 作成時・更新時に `billing_mode = subscription` が付き、
  呼び出しは `pricing_source = subscription`、コスト $0 として集計し、
  「価格未設定」とは分けて表示します。混在する集計行はサブスクリプションと
  表示せず、未設定価格のリクエストも別途計上します。

## プロンプトキャッシュ（入力トークンの再利用）

Provider のプロンプトキャッシュは「tools → system → messages の接頭辞が
バイト単位で一致する」間だけヒットします。Docker 版（Python）は次のように
制御しています。

- **system ヘッドの並び**: Memory / Skills / Knowledge を先頭に、実行中に書き換わる
  要約と Task state を末尾に置きます。`update_plan` で Task state が変わっても、
  キャッシュ済みの接頭辞は失効しません。
- **Anthropic**: breakpoint は「ツール一覧の末尾」「system の安定部分の末尾」
  「直近 2 メッセージの末尾」の最大 4 個です。メッセージ側の breakpoint は
  Run の 2 回目以降のリクエストだけで付与します（初回は書き込みコストが
  無駄になるため）。`cache_control` を拒否するゲートウェイでは 1 回だけ
  マーカーなしで再試行します。Provider ごとに `prompt_caching: false`
  （`extra_config` でも可）で無効化できます。
- **OpenAI / ChatGPT**: `prompt_cache_key` に会話 ID（無い場合は URL から導出する
  安定値）を渡します。ゲートウェイ経由の `/responses` には送りません。
- **上限到達時の最終ターン**: ツール一覧を落とさず `tool_choice: none` で呼び出しを
  禁止します（ツール一覧がキャッシュ接頭辞の先頭にあるため）。拡張思考と
  OpenAI 互換エンドポイントでは従来どおりツール一覧を外します。

ヒット状況は次で確認できます。

- `GET /api/v1/settings/usage`: `cached_tokens` / `cache_write_tokens` /
  `uncached_input_tokens` / `cache_hit_ratio` をモデル・Provider・日別に出力。
- `GET /api/v1/runs/{key}/usage`: 1 つの Run の各ステップごとのキャッシュ内訳。
- Run の `context_trace`: `head_stable_hash` が同一 Run 内で変わらなければ、
  system の安定接頭辞は保たれています。

## LAN/VPNとTLS

Dockerの公開ポートへLANのプライベートIPアドレスで直接アクセスする場合は、初期設定を含め、そのIPアドレス・ポートと一致するOriginが自動的に許可されます。localhostからのアクセスも従来どおり利用できます。HTTPS対応Reverse Proxy、独自ドメイン、またはインターネット公開では、ホスト側で `MIX_BIND` と正確な `PUBLIC_ORIGIN` を設定してappを再作成してください。これらはDocker起動境界の設定なのでWeb UIでは変更しません。LAN利用にもHTTPS対応Reverse ProxyまたはVPNを推奨します。不特定ユーザーへ公開する構成ではありません。

## MCP

Filesystemテンプレートを導入する場合は「一般・通信」で `registry.npmjs.org` を許可してから、MCP画面の「パッケージを導入」を実行します。依存取得先が別ドメインなら追加が必要です。初期版はnpmのinstall scriptsを実行しません。

Filesystemの接続設定は `/packages/node_modules/.bin/mcp-server-filesystem`、引数は `["/shared"]`。これはTerminalの `/workspace` と別のMCP専用領域です。

汎用stdioはインストール済み実行ファイルを指定します。npx/uvxによるTool実行時の自動ダウンロードは禁止します。初期版の自動パッケージ導入はFilesystemのみです。他の実行環境が必要な場合はRunnerイメージを拡張してください。Remote HTTPはHTTPS、Bearer/カスタムHeader、OAuth認証フローに対応します。OAuthは接続先Serverとの実接続確認が必要です。private IP接続は未対応です。

接続の編集後は既存Toolを無効化し、「接続・Tool取得」をやり直します。Secret欄は空欄で保持、`{}`で削除します。MCP Serverの標準エラーはSecret漏えいを避けてアプリログに流しません。

## バックアップ・復元

全RunとバックグラウンドProcessを停止し、設定画面で12文字以上のパスフレーズを入力してダウンロードします。バックアップはAES-GCM + scrypt。DB、暗号鍵、添付、workspace、MCP共有領域を含みます。

これとは別に、`docker compose up` は **Alembic migration の直前に PostgreSQL の論理バックアップ**を `db-backups` volume へ自動取得します（`db-backup` サービス）。保持するのは最新10世代です。初回起動時は空のDBをダンプするだけで、既存データには触れません。マイグレーションが失敗した場合は `migrate` が停止するため、アプリは起動しません。その場合は `db-backups` の直前のダンプから復元してください。

```sh
# 失敗した migration のあと、アプリと migration を止めて復元する
docker compose stop app migrate
docker compose run --rm --no-deps db-backup sh -c \
  'export PGPASSWORD="$(cat /db-secret/password)"; \
   ls -1t /backups/mix-*.dump | head -1; \
   pg_restore --clean --if-exists -h db -U mix -d mix "$(ls -1t /backups/mix-*.dump | head -1)"'
docker compose up -d
```

ダンプは `pg_dump -Fc`（custom形式）です。`db-backups` volume は暗号化されていないため、ホストのディスク暗号化やアクセス制御で保護してください。設定画面の暗号化バックアップとは用途が異なります（前者は更新前の復旧、後者は環境移行・完全バックアップ）。

初期版の上限は暗号化前256MB、Runner領域ごと64MB・1万ファイル。symlink・特殊ファイルは非対応です。パッケージキャッシュ・Browser Cookieはバックアップしません。新しい環境への復元後、必要なMCPパッケージを再導入してください。

復元には管理者ログインが必要です。空の環境では一時的な管理者を作成してから復元します。復元後はバックアップに含まれる管理者で再ログインします。

復元前の暗号化退避はdata volumeの `restore-rollback.mix`、古い添付は `rollback-*` に残ります。Runnerも `.mix-rollback-*` に以前のファイルを保持します。自動削除はしません。これらの退避はディスクを消費するので、検証済みバックアップを別に確保してから管理者が整理してください。

復元途中に停止した場合、起動時に退避アーカイブから回復します。回復用のパスフレーズは鍵用volumeの `restore-passphrase` に master key で暗号化して一時保存し、完了時に削除します。Runnerに接続できず回復できない場合は起動を失敗させます。鍵volumeも含めて保全してください。DBだけのバックアップではSecretを復号できません。

## 開発用画面確認

画面検証はCompose profile `preview` の使い捨てPostgreSQL環境で行います。テストProviderは `tests/fixtures/fake_provider.py` にあり、実AIではない旨を返します。製品のProviderフォールバックには使用しません。

## エージェントのフェーズ別タイミング

どのフェーズが遅いかを切り分けるため、Runの1ステップごとに所要時間を記録できます。既定では**何も出力しません**。`MIX_RUN_PERF_LOG=1` を設定したときだけ、ロガー `mix_agent.perf.run` から INFO レコードが出ます。`MIX_LOG_FORMAT=json` と併用すると `run_id` / `step` / `phase` / `ms` が構造化されて出るため、ログ collector で集計できます。

```sh
# .env に書くか、起動時に環境変数として渡す（compose が app へ引き継ぎます）
MIX_RUN_PERF_LOG=1 MIX_LOG_FORMAT=json docker compose up -d --build
```

主な `phase`: `tools`（保留ツールの実行）、`checkpoint`、`stagnation`、`auto_route`、`compact`（コンテキスト圧縮）、`provider`（初回トークンからストリーム完了まで）、`response`（ToolCall作成と回答評価）、`memory`、`finish`。`provider` が大きい場合はプロバイダー側、`compact` が大きい場合はコンテキスト量、`tools` が大きい場合はツール側を疑ってください。

完了回答のTTFT／生成時間は、Auto・pinned を問わず `performance_events`（PostgreSQL）に保存され、UI のメッセージメタデータにも `performance` として入ります。ステップ途中の失敗は `AutoReliabilityEvent`（Auto選択時のみ）で追跡できます。

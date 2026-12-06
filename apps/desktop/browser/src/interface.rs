//! The Browser Tool contract surfaced to the Tool Registry.
//!
//! The Desktop implementation lives in `app/src/webview_browser`; Docker keeps
//! its Playwright backend. Neither the Agent nor the Tool Registry depends on a
//! concrete browser engine.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserCall {
    pub workspace_id: uuid::Uuid,
    pub action: BrowserAction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BrowserAction {
    Navigate {
        url: String,
    },
    /// Click an element. `selector` stays a plain string so older callers keep
    /// working; `ref` is the stable handle produced by `snapshot`.
    Click {
        selector: String,
        #[serde(default, rename = "ref")]
        reference: Option<String>,
    },
    /// Click viewport coordinates (manual takeover).
    ClickAt {
        x: i32,
        y: i32,
    },
    Type {
        selector: String,
        text: String,
        #[serde(default, rename = "ref")]
        reference: Option<String>,
        #[serde(default)]
        clear: bool,
    },
    /// Type into the currently focused element (manual takeover).
    TypeActive {
        text: String,
    },
    Press {
        key: String,
    },
    Hover {
        selector: String,
        #[serde(default, rename = "ref")]
        reference: Option<String>,
    },
    Select {
        selector: String,
        value: String,
        #[serde(default, rename = "ref")]
        reference: Option<String>,
    },
    Check {
        selector: String,
        checked: bool,
        #[serde(default, rename = "ref")]
        reference: Option<String>,
    },
    Scroll {
        x: i32,
        y: i32,
    },
    Dom {
        selector: Option<String>,
    },
    /// Structured text/link extraction for evidence gathering.
    Extract {
        selector: String,
        #[serde(default = "default_extract_limit")]
        limit: usize,
    },
    /// Accessibility-oriented element tree with refs for subsequent actions.
    Snapshot {
        #[serde(default = "default_snapshot_nodes")]
        max_nodes: usize,
    },
    Screenshot {
        full_page: bool,
    },
    Evaluate {
        script: String,
    },
    WaitFor {
        condition: WaitCondition,
        timeout_ms: u64,
    },
    /// Read the current URL and title.
    Info,
    Reload,
    Back,
    Forward,
    Tabs,
    NewTab {
        #[serde(default)]
        url: Option<String>,
    },
    SwitchTab {
        tab_id: String,
    },
    CloseTab {
        #[serde(default)]
        tab_id: Option<String>,
    },
    Close,
}

fn default_extract_limit() -> usize {
    crate::interface::MAX_EXTRACT_ITEMS
}

fn default_snapshot_nodes() -> usize {
    crate::interface::MAX_SNAPSHOT_NODES
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WaitCondition {
    Selector {
        selector: String,
    },
    Url {
        url: String,
    },
    Text {
        text: String,
    },
    /// Wait until `document.readyState === "complete"`.
    Load,
    Function {
        script: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserResponse {
    pub ok: bool,
    pub payload: serde_json::Value,
    pub artifact_id: Option<String>,
    pub error: Option<String>,
}

impl BrowserResponse {
    pub fn ok(payload: serde_json::Value) -> Self {
        Self {
            ok: true,
            payload,
            artifact_id: None,
            error: None,
        }
    }

    pub fn err(message: impl Into<String>) -> Self {
        let message = message.into();
        Self {
            ok: false,
            payload: serde_json::Value::Null,
            artifact_id: None,
            error: Some(message),
        }
    }
}

/// The engine-neutral surface the Tool Registry drives.
///
/// Desktop implements this with an in-window Tauri child WebView. Docker does
/// not use this trait (it exposes `browser_*` tools directly), but the action
/// vocabulary is shared.
#[async_trait]
pub trait BrowserHost: Send + Sync {
    async fn invoke(&self, call: BrowserCall) -> anyhow::Result<BrowserResponse>;
    fn allows_local(&self) -> bool;
    async fn set_allow_local(&self, value: bool);
}

/// Hard ceiling on an `evaluate` / `wait_for(function)` script.
///
/// An unbounded script is an unbounded prompt injection into the page: the
/// model could paste megabytes of JS and blow up the CDP message or the page
/// itself. 16 KB is generous for any legitimate probe.
pub const MAX_EVALUATE_SCRIPT_BYTES: usize = 16 * 1024;

/// Caps shared with the canonical contract. A page can produce megabytes of
/// `innerHTML`; returning that unchanged burns the model's context and the
/// user's budget, so every text-producing action truncates.
pub const MAX_DOM_CHARS: usize = 200_000;
pub const MAX_TEXT_CHARS: usize = 30_000;
pub const MAX_SNAPSHOT_NODES: usize = 300;
pub const MAX_SCREENSHOT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_EXTRACT_ITEMS: usize = 100;

/// The cross-edition action contract, embedded at compile time. Keeping it as
/// data means Desktop and Docker cannot drift on action names without a test
/// (and a CI parity script) noticing.
pub const BROWSER_CONTRACT_JSON: &str =
    include_str!("../../../../packages/tool_contracts/browser.json");

pub fn browser_contract() -> serde_json::Value {
    serde_json::from_str(BROWSER_CONTRACT_JSON)
        .expect("packages/tool_contracts/browser.json must be valid JSON")
}

/// Actions the Desktop surface advertises, in contract order.
pub fn desktop_contract_actions() -> Vec<String> {
    browser_contract()["surfaces"]["desktop"]["expose"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Actions the model may choose. `click_at` and `type_active` exist for the
/// manual live-view surface; advertising raw viewport coordinates and typing
/// into whatever happens to have focus invites blind clicks. The contract
/// marks them `manual_only`, and the Agent tool spec filters them out while the
/// human-facing commands keep accepting them.
pub fn desktop_agent_actions() -> Vec<String> {
    let contract = browser_contract();
    let manual: std::collections::HashSet<&str> = contract["surfaces"]["desktop"]["manual_only"]
        .as_array()
        .map(|items| items.iter().filter_map(|item| item.as_str()).collect())
        .unwrap_or_default();
    desktop_contract_actions()
        .into_iter()
        .filter(|action| !manual.contains(action.as_str()))
        .collect()
}

/// Reject empty scripts, scripts over [`MAX_EVALUATE_SCRIPT_BYTES`], and
/// scripts that reach for the network.
///
/// `evaluate` runs with the page's ambient authority (cookies, intranet
/// access), so a model-supplied `fetch("http://169.254.169.254/")` inside an
/// otherwise innocent probe is the same SSRF as a `navigate` there — only
/// laundered through JS.
///
/// The gate is fail-closed on purpose: *any* network-reaching or
/// evaluation-shaping token is refused, even at the cost of rejecting a
/// creative-but-benign probe (the model can use `web_fetch` for network
/// reads and plain DOM expressions for probes). Capability tokens are matched
/// as whole identifiers (case-insensitively), so a call or property access
/// such as `fetch(`, `window.fetch` or `fetch.bind(...)` is still refused while
/// innocent words that merely contain the token (`fetching`, `prefetch`,
/// `fetchData`) are not. That is a false-positive reduction only — the token
/// itself remains blocked in every capability shape. Other checks cover the
/// standard obfuscations:
/// - direct tokens (`fetch(`, `XMLHttpRequest`, `WebSocket(`, `EventSource(`,
///   `sendBeacon`, `importScripts(`),
/// - dynamic-code shaping (`eval(`, `Function(`, `import(`) that would let a
///   script build a forbidden token at runtime (`eval("fe"+"tch(...)")`),
/// - quoted property access (`["fetch"]`, `['fetch']`, `["xmlhttprequest"]`)
///   that reaches the same capability without the call token,
/// - URL literals pointing at local/private targets (`http://127.․`,
///   `localhost`, `169.254`, `file:`, …) so an `evaluate` that steers the
///   page (`location.href = "http://127.0.0.1/…"`) cannot bypass the
///   `navigate` gate, which only sees the `navigate` action.
///
/// A substring gate still cannot stop every shape (split-string
/// construction, DNS names that resolve locally, redirect chains), so it stays
/// the first layer only. The enforced layer is the WebView host: every page
/// target gets the `egress_guard` initialization script (see
/// `app/src/webview_browser/js.rs`), and agent-supplied `evaluate` /
/// `wait_for(function)` scripts run with a strict flag that limits network
/// sinks to the page's own origin. `navigate` separately goes through
/// [`reject_private_navigate_url_resolved`]. There is no CDP `Fetch`
/// interception in the native WebView, so page-initiated subresources remain a
/// best-effort shim rather than a security boundary.
/// Case-insensitive search for `token` as a whole JS identifier.
///
/// The network tokens are capabilities only when they stand alone: `fetch(`,
/// `window.fetch`, `fetch.bind(...)`, ``fetch`...` `` etc. Requiring identifier
/// boundaries around the token refuses every one of those call / member-access
/// shapes, while a larger word such as `fetching` or `prefetch` is not the
/// capability and is allowed. Quoted access (`window["fetch"]`) is checked
/// separately below, so narrowing this match does not open that bypass.
fn contains_capability_token(lowered: &str, token: &str) -> bool {
    let is_ident = |c: char| c.is_alphanumeric() || c == '_';
    let mut from = 0;
    while let Some(offset) = lowered[from..].find(token) {
        let start = from + offset;
        let end = start + token.len();
        let before_ok = start == 0
            || lowered[..start]
                .chars()
                .next_back()
                .is_none_or(|c| !is_ident(c));
        let after_ok =
            end == lowered.len() || lowered[end..].chars().next().is_none_or(|c| !is_ident(c));
        if before_ok && after_ok {
            return true;
        }
        // Skip past this occurrence; tokens never overlap themselves.
        from = end;
    }
    false
}

pub fn validate_evaluate_script(script: &str) -> anyhow::Result<()> {
    if script.trim().is_empty() {
        anyhow::bail!("evaluate script must not be empty");
    }
    if script.len() > MAX_EVALUATE_SCRIPT_BYTES {
        anyhow::bail!(
            "evaluate script is {} bytes, over the {} byte limit",
            script.len(),
            MAX_EVALUATE_SCRIPT_BYTES
        );
    }
    // Lowercase once: `Fetch(`, `FETCH(`, `fEtCh(` are the same capability.
    let lowered = script.to_lowercase();
    // Network capabilities. A bare identifier boundary (not a raw substring)
    // keeps `.fetch(`, `window.fetch`, `fetch.bind(...)` and ``fetch`...```
    // blocked while letting `fetching` / `prefetch` probes through.
    for token in [
        "fetch",
        "xmlhttprequest",
        "websocket",
        "eventsource",
        "sendbeacon",
        "importscripts",
        "webtransport",
        "rtcpeerconnection",
    ] {
        if contains_capability_token(&lowered, token) {
            anyhow::bail!(
                "evaluate script reaches the network via `{token}`; use the web_fetch tool instead"
            );
        }
    }
    // Dynamic-code shaping that would let the script assemble a forbidden
    // token at runtime (`eval("fe" + "tch(...)")`, `Function("fetch(...)")`,
    // `import("…")`). Case-sensitive for `Function`/`import` so the
    // lowercase `function` keyword and ordinary prose keep working; `eval`
    // is matched case-insensitively because no DOM probe needs it. Spaced
    // forms (`eval (…`, `import (…)`) are valid JS and gated the same way.
    for token in ["Function(", "Function (", "import(", "import ("] {
        if script.contains(token) {
            anyhow::bail!(
                "evaluate script builds code at runtime via `{token}`; use a plain DOM expression instead"
            );
        }
    }
    if lowered.contains("eval(") || lowered.contains("eval (") {
        anyhow::bail!(
            "evaluate script builds code at runtime via `eval`; use a plain DOM expression instead"
        );
    }
    // Quoted property access reaches the same capability without the call
    // token (`window["fetch"](…)`, `globalThis['xmlhttprequest']`).
    for token in [
        "\"fetch\"",
        "'fetch'",
        "\"xmlhttprequest\"",
        "'xmlhttprequest'",
    ] {
        if lowered.contains(token) {
            anyhow::bail!(
                "evaluate script reaches the network via `{token}`; use the web_fetch tool instead"
            );
        }
    }
    // Local/private URL literals and page-steering sinks: `evaluate` can
    // navigate the page (`location.href = "http://127.0.0.1:8000/…"`) without
    // going through the `navigate` gate. The sink names are refused *even when
    // the URL is assembled at runtime* (`'http://' + '127' + '.0.0.1'`), which
    // a URL-only substring check would miss. URL tokens are matched as
    // substrings so every spelling (`http://127.0.0.1`, `//localhost:3000`,
    // `"169.254.169.254"`, `0x7f000001`, `localtest.me`) is caught.
    // Bare `10.` / `file:` are deliberately *not* matched as URLs: `10.5` is a
    // plausible number in a probe and `profile:` contains `file:` — those two
    // only count in URL-authority form (`//10.`, `file://`).
    for token in [
        "127.",
        "127.1",
        "0x7f",
        "2130706433",
        "localhost",
        "169.254.",
        "192.168.",
        "://10.",
        "//10.",
        "0.0.0.0",
        "::1",
        "::ffff:",
        "metadata.google",
        "localtest.me",
        "nip.io",
        "sslip.io",
        "file://",
        "javascript:",
        "data:text/html",
        // Steering sinks, regardless of the destination string shape.
        "location.href",
        "location.replace",
        "location.assign",
        "document.location",
        "window.open",
        "new url(",
    ] {
        if lowered.contains(token) {
            anyhow::bail!(
                "evaluate script targets a local/private resource or steers navigation via `{token}`; that destination is not reachable from evaluate"
            );
        }
    }
    // `172.16.0.0/12` (172.16.–172.31.) is the remaining RFC1918 range; the
    // bare `172.` prefix would false-positive on ordinary numbers, so scan
    // the three-digit second octets explicitly.
    for octet in 16..=31 {
        let token = format!("172.{octet}.");
        if lowered.contains(&token) {
            anyhow::bail!(
                "evaluate script targets a local/private resource via `{token}`; that destination is not reachable from evaluate"
            );
        }
    }
    Ok(())
}

/// Refuse `navigate` targets that are not a plain web URL or that resolve to a
/// private literal IP.
///
/// This is the browser-side equivalent of the tools crate's egress
/// private-IP deny, kept local (rather than depending on `mixd-tools`) so the
/// browser crate stays backend-swappable. Only `http`/`https` are accepted;
/// `about:blank` is the one non-network destination. Everything else —
/// `file:`, `data:`, `javascript:`, `chrome:` — is refused. Letting those
/// through would let a model read local files or run a script in a page that
/// never passed [`validate_evaluate_script`].
///
/// Two layers: the synchronous literal check below rejects a private IP
/// written directly in the URL (the cloud-metadata / loopback SSRF shape)
/// before the engine ever dials it. Hostnames are *not* resolved here — use
/// [`reject_private_navigate_url_resolved`] on the async path (the browser
/// backend's `navigate` and `wait_for(url)` both call it) so a hostname that
/// *resolves* to a private address is refused too. A TOCTOU remains (DNS can
/// change between the check and the dial); the native WebView has no CDP
/// request interception, so this stays a pre-dial check rather than a
/// per-request guarantee. See [`validate_evaluate_script`] for the JS side.
pub fn reject_private_navigate_url(url: &str) -> anyhow::Result<()> {
    reject_private_navigate_url_with(url, false)
}

/// As [`reject_private_navigate_url`], but with an explicit local-network
/// opt-in. Even in opt-in mode the cloud metadata / link-local range stays
/// blocked: "let the agent open my Vite server" must not become "let the agent
/// read 169.254.169.254".
pub fn reject_private_navigate_url_with(url: &str, allow_private: bool) -> anyhow::Result<()> {
    let parsed = url::Url::parse(url).map_err(|e| anyhow::anyhow!("invalid navigate url: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        // `about:blank` is the initial document and a safe way to clear the
        // tab. Every other non-web scheme is refused rather than passed to
        // the browser engine.
        "about" if is_about_blank(&parsed) => return Ok(()),
        other => anyhow::bail!(
            "refusing to navigate to unsupported scheme `{other}`; only http, https and about:blank are allowed"
        ),
    }
    let Some(host) = parsed.host_str() else {
        anyhow::bail!("navigate url is missing a host");
    };
    // `host_str` keeps IPv6 brackets; strip them before parsing as an IP.
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
        .to_string();
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        if is_forbidden_ip(&ip, allow_private) {
            anyhow::bail!("refusing to navigate to private IP {ip}");
        }
    }
    Ok(())
}

/// [`reject_private_navigate_url`] plus DNS: resolve the hostname and refuse
/// when *any* resolved address is private.
///
/// Async because resolution is I/O; callers on the sync path (tool-argument
/// parsing) keep using the literal check, and the backend re-checks with this
/// before dialling.
pub async fn reject_private_navigate_url_resolved(url: &str) -> anyhow::Result<()> {
    reject_private_navigate_url_resolved_with(url, false).await
}

pub async fn reject_private_navigate_url_resolved_with(
    url: &str,
    allow_private: bool,
) -> anyhow::Result<()> {
    reject_private_navigate_url_with(url, allow_private)?;
    let parsed = url::Url::parse(url).map_err(|e| anyhow::anyhow!("invalid navigate url: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        "about" if is_about_blank(&parsed) => return Ok(()),
        _ => return Ok(()),
    }
    let Some(host) = parsed.host_str() else {
        return Ok(());
    };
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
        .to_string();
    // A literal IP already passed the check above; nothing left to resolve.
    if bare.parse::<std::net::IpAddr>().is_ok() {
        return Ok(());
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    // `lookup_host` resolves the name; every address is gated, not just the
    // first — a hostname round-robining between public and private answers
    // must still be refused.
    match tokio::net::lookup_host((bare, port)).await {
        Ok(addrs) => {
            for addr in addrs {
                if is_forbidden_ip(&addr.ip(), allow_private) {
                    anyhow::bail!(
                        "refusing to navigate to {url}: resolves to private IP {}",
                        addr.ip()
                    );
                }
            }
            Ok(())
        }
        Err(err) => {
            // Fail closed: an unresolvable navigation target is refused rather
            // than handed to the engine to resolve on its own (which would skip
            // the gate entirely).
            anyhow::bail!("refusing to navigate to {url}: DNS resolution failed: {err:#}");
        }
    }
}

/// Whether an address must be refused. `allow_private` relaxes loopback,
/// RFC1918 and IPv6 unique-local, but never link-local/metadata, multicast or
/// the unspecified address.
///
/// Shared with the Tool Registry's egress policy (`mixd_tools::egress`) so the
/// browser and the HTTP tools cannot drift on what "private" means.
pub fn is_forbidden_ip(ip: &std::net::IpAddr, allow_private: bool) -> bool {
    if !allow_private {
        return is_private_ip(ip);
    }
    match ip {
        std::net::IpAddr::V4(v4) => is_forbidden_v4_with_local(*v4),
        std::net::IpAddr::V6(v6) => {
            // An IPv4-mapped address (`::ffff:169.254.169.254`) reaches the
            // IPv4 service behind it. Without this mapping the local opt-in
            // would re-open the metadata endpoint the non-opt-in path blocks.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_forbidden_v4_with_local(v4);
            }
            v6.is_unspecified()
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
                || (v6.segments()[0] & 0xff00) == 0xff00 // ff00::/8 multicast
                || v6.segments()[0] == 0x0100 // 100::/64 discard-only
        }
    }
}

fn is_forbidden_v4_with_local(v4: std::net::Ipv4Addr) -> bool {
    let raw = u32::from(v4);
    // 0.0.0.0/8, 169.254.0.0/16, 224.0.0.0/4, 240.0.0.0/4. Everything else
    // (loopback, RFC1918, CGNAT, documentation/benchmark ranges) is reachable
    // once the user opts in; the ranges here stay blocked because they are
    // metadata/unspecified or cannot be a real host.
    (raw & 0xff00_0000) == 0
        || (raw & 0xffff_0000) == 0xa9fe_0000
        || (raw & 0xf000_0000) == 0xe000_0000
        || (raw & 0xf000_0000) == 0xf000_0000
}

/// True when the parsed URL is exactly `about:blank`.
fn is_about_blank(url: &url::Url) -> bool {
    url.as_str() == "about:blank"
}

pub fn is_private_ip(ip: &std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_private_v4(*v4),
        std::net::IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4() {
                return is_private_v4(v4);
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 unique-local
                || (v6.segments()[0] & 0xff00) == 0xff00 // ff00::/8 multicast
                || v6.segments()[0] == 0x0100 // 100::/64 discard-only
        }
    }
}

/// Literal-IP ranges the browser must never navigate to: loopback, RFC1918,
/// link-local (the cloud metadata service lives at `169.254.169.254`), CGNAT,
/// and multicast/reserved space.
fn is_private_v4(ip: std::net::Ipv4Addr) -> bool {
    const BLOCKS: &[(u32, u8)] = &[
        (0x0000_0000, 8),  // 0.0.0.0/8
        (0x0a00_0000, 8),  // 10.0.0.0/8
        (0x6440_0000, 10), // 100.64.0.0/10 CGNAT
        (0x7f00_0000, 8),  // 127.0.0.0/8 loopback
        (0xa9fe_0000, 16), // 169.254.0.0/16 link-local / metadata
        (0xac10_0000, 12), // 172.16.0.0/12
        (0xc000_0000, 24), // 192.0.0.0/24 IETF protocol assignments
        (0xc000_0200, 24), // 192.0.2.0/24 TEST-NET-1
        (0xc0a8_0000, 16), // 192.168.0.0/16
        (0xc612_0000, 15), // 198.18.0.0/15 benchmarking
        (0xc633_6400, 24), // 198.51.100.0/24 TEST-NET-2
        (0xcb00_7100, 24), // 203.0.113.0/24 TEST-NET-3
        (0xe000_0000, 4),  // 224.0.0.0/4 multicast
        (0xf000_0000, 4),  // 240.0.0.0/4 reserved
    ];
    let raw = u32::from(ip);
    BLOCKS.iter().any(|(net, prefix)| {
        // A `/0` prefix would shift by the full 32 bits, which panics in
        // debug (and wraps in release): guard it the way `egress.rs` does.
        if *prefix == 0 {
            return true;
        }
        let mask = u32::MAX.checked_shl((32 - prefix) as u32).unwrap_or(0);
        (raw & mask) == (net & mask)
    })
}

/// JSON schema for the single `browser` Tool the Agent sees.
pub fn browser_tool_spec() -> serde_json::Value {
    let actions = desktop_agent_actions();
    serde_json::json!({
        "name": "browser",
        "description": "Drive the app's native browser WebView: navigate, inspect an accessibility snapshot, click/type, hover, select, check, scroll, read capped DOM/structured content, screenshot, evaluate JavaScript, wait for conditions, and manage tabs. The user and the agent share the same page and browser data.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": actions,
                    "description": "Operation to perform. Prefer `snapshot` then act on a returned `ref` when CSS selectors are fragile."
                },
                "url": { "type": "string", "description": "Target URL for navigate / new_tab / wait_for(url)." },
                "selector": { "type": "string", "description": "CSS selector for click / type / hover / select / check / dom / extract / wait_for(selector)." },
                "ref": { "type": "string", "description": "Stable element ref returned by `snapshot` (e.g. r12). Preferred over selector." },
                "text": { "type": "string", "description": "Text to type, or text to wait for." },
                "key": { "type": "string", "description": "Keyboard key for `press` (Enter, Tab, Escape, ArrowDown, ...)." },
                "value": { "type": "string", "description": "Option value for `select`." },
                "checked": { "type": "boolean", "description": "Desired state for `check`." },
                "clear": { "type": "boolean", "default": false, "description": "Clear the field before typing." },
                "x": { "type": "integer", "description": "Scroll delta X / click_at coordinate." },
                "y": { "type": "integer", "description": "Scroll delta Y / click_at coordinate." },
                "script": { "type": "string", "description": "JavaScript for evaluate / wait_for(function)." },
                "condition": { "type": "string", "enum": ["selector", "url", "text", "load", "function"], "description": "Condition kind for wait_for." },
                "full_page": { "type": "boolean", "default": false, "description": "Capture the full scrollable page." },
                "max_nodes": { "type": "integer", "minimum": 1, "maximum": 300, "default": 300, "description": "Snapshot node cap." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20, "description": "Extract item cap." },
                "tab_id": { "type": "string", "description": "Target id for switch_tab / close_tab (from `tabs`)." },
                "timeout_ms": { "type": "integer", "default": 10000, "description": "Maximum wait in milliseconds (capped at 60000)." },
                "split_ratio": {
                    "type": "number",
                    "minimum": 0.2,
                    "maximum": 0.8,
                    "description": "Optional presentation hint for the desktop app: share of the window width used by the browser split view (0.2–0.8). Does not change page content."
                }
            },
            "required": ["action"]
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_literal_ips_are_rejected_for_navigate() {
        for url in [
            "http://127.0.0.1/",
            "http://10.0.0.1/",
            "http://192.168.1.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]/",
        ] {
            assert!(
                reject_private_navigate_url(url).is_err(),
                "{url} must be blocked"
            );
        }
    }

    #[test]
    fn local_opt_in_allows_loopback_but_not_metadata() {
        for url in [
            "http://127.0.0.1:5173/",
            "http://localhost:3000/",
            "http://[::1]:5173/",
        ] {
            assert!(reject_private_navigate_url_with(url, true).is_ok());
        }
        for url in [
            "http://169.254.169.254/latest/meta-data/",
            "http://[fe80::1]/",
            // The IPv4-mapped spelling must not re-open the metadata service
            // once the local opt-in is on.
            "http://[::ffff:169.254.169.254]/",
        ] {
            assert!(reject_private_navigate_url_with(url, true).is_err());
        }
        assert!(reject_private_navigate_url_with("http://127.0.0.1/", false).is_err());
    }

    #[test]
    fn non_web_schemes_are_refused() {
        for url in [
            "file:///etc/passwd",
            "data:text/html,<script>fetch('https://example.com')</script>",
            "javascript:alert(1)",
            "chrome://settings",
        ] {
            assert!(
                reject_private_navigate_url(url).is_err(),
                "{url} must not reach the browser engine"
            );
        }
        assert!(reject_private_navigate_url("about:blank").is_ok());
    }

    #[test]
    fn the_model_spec_hides_manual_only_actions() {
        let spec = browser_tool_spec();
        let actions = spec["parameters"]["properties"]["action"]["enum"]
            .as_array()
            .expect("enum")
            .iter()
            .filter_map(|v| v.as_str())
            .collect::<Vec<_>>();
        assert!(!actions.contains(&"click_at"));
        assert!(!actions.contains(&"type_active"));
        assert!(actions.contains(&"click"));
        assert!(actions.contains(&"snapshot"));
    }

    #[test]
    fn the_model_spec_exposes_the_split_hint() {
        let spec = browser_tool_spec();
        let ratio = &spec["parameters"]["properties"]["split_ratio"];
        assert_eq!(ratio["type"], "number");
        assert_eq!(ratio["minimum"], 0.2);
        assert_eq!(ratio["maximum"], 0.8);
        // A hint must never become a required argument.
        let required = spec["parameters"]["required"].as_array().expect("required");
        assert!(!required.iter().any(|value| value == "split_ratio"));
    }

    #[test]
    fn public_urls_pass_the_navigate_gate() {
        for url in [
            "https://example.com/",
            "https://93.184.216.34/",
            "about:blank",
        ] {
            assert!(
                reject_private_navigate_url(url).is_ok(),
                "{url} must be allowed"
            );
        }
    }

    /// Parity vectors for the three IP gates that must agree.
    ///
    /// Canonical source for the JS subresource mirror in
    /// `app/src/webview_browser/js.rs` (`privateV4` block list) and the tools
    /// egress policy (`mixd_tools::egress`, which delegates to
    /// `is_forbidden_ip` / `is_private_ip` here). If this test is updated, the
    /// JS block list must be updated to match, and vice versa.
    #[test]
    fn ip_parity_vectors() {
        use std::net::IpAddr;
        // (ip, is_private, forbidden_default, forbidden_with_local_opt_in)
        let vectors: &[(&str, bool, bool, bool)] = &[
            ("127.0.0.1", true, true, false),
            ("10.0.0.1", true, true, false),
            ("172.16.0.1", true, true, false),
            ("172.31.255.255", true, true, false),
            ("192.168.1.1", true, true, false),
            ("100.64.0.1", true, true, false),
            ("0.0.0.0", true, true, true),
            ("169.254.169.254", true, true, true),
            ("224.0.0.1", true, true, true),
            ("::1", true, true, false),
            ("fe80::1", true, true, true),
            ("::ffff:169.254.169.254", true, true, true),
            ("::ffff:127.0.0.1", true, true, false),
            ("93.184.216.34", false, false, false),
            ("8.8.8.8", false, false, false),
            ("2606:2800:220:1:248:1893:25c8:1946", false, false, false),
        ];
        for (raw, private, forbidden, forbidden_local) in vectors {
            let ip: IpAddr = raw.parse().expect("vector must parse");
            assert_eq!(is_private_ip(&ip), *private, "{raw} private");
            assert_eq!(is_forbidden_ip(&ip, false), *forbidden, "{raw} forbidden");
            assert_eq!(
                is_forbidden_ip(&ip, true),
                *forbidden_local,
                "{raw} forbidden with local opt-in"
            );
        }
        // The JS mirror's block list (net, bits) must equal the Rust
        // `is_private_v4` BLOCKS above — copy-paste parity, checked by eye
        // against `app/src/webview_browser/js.rs`.
        const EXPECTED_V4_BLOCKS: &[(u32, u8)] = &[
            (0x0000_0000, 8),
            (0x0a00_0000, 8),
            (0x6440_0000, 10),
            (0x7f00_0000, 8),
            (0xa9fe_0000, 16),
            (0xac10_0000, 12),
            (0xc000_0000, 24),
            (0xc000_0200, 24),
            (0xc0a8_0000, 16),
            (0xc612_0000, 15),
            (0xc633_6400, 24),
            (0xcb00_7100, 24),
            (0xe000_0000, 4),
            (0xf000_0000, 4),
        ];
        assert_eq!(EXPECTED_V4_BLOCKS.len(), 14, "block list drift");
        for (net, bits) in EXPECTED_V4_BLOCKS {
            let ip = IpAddr::from(std::net::Ipv4Addr::from(*net));
            assert!(is_private_ip(&ip), "{net:#x}/{bits} must be private");
        }
    }

    #[test]
    fn evaluate_scripts_are_bounded_and_non_empty() {
        assert!(validate_evaluate_script("").is_err());
        assert!(validate_evaluate_script("   \n ").is_err());
        assert!(validate_evaluate_script("document.title").is_ok());
        let big = "x".repeat(MAX_EVALUATE_SCRIPT_BYTES + 1);
        assert!(validate_evaluate_script(&big).is_err());
    }

    #[test]
    fn evaluate_scripts_that_reach_the_network_are_rejected() {
        // `evaluate` runs with the page's authority, so a model-supplied
        // fetch is SSRF laundered through JS — the same shape `navigate`
        // gating exists for. Kept in step with `validate_evaluate_script`.
        for script in [
            "fetch('http://169.254.169.254/latest/meta-data/')",
            "new XMLHttpRequest()",
            "new WebSocket('ws://example.com/')",
            "new EventSource('/events')",
            // Case and member-expression obfuscations of the same capability.
            "Fetch('https://example.com/')",
            "window.fetch('/api')",
            "globalThis.fetch.bind(globalThis)",
            "navigator.sendBeacon('/log', data)",
            "new WebTransport('https://example.com/')",
            // Dynamic-code shaping that assembles a forbidden token at runtime.
            "eval(\"fe\" + \"tch('https://example.com/')\")",
            "Function('fetch(\"https://example.com/\")')()",
            "import('https://example.com/module.js')",
            "window[\"fetch\"]('/api')",
            // Local/private steering that bypasses the `navigate` gate
            // (`evaluate` never passes through it).
            "location.href = 'http://127.0.0.1:8000/admin'",
            "location.href = 'http://localhost:3000/'",
            "location.href = 'http://10.0.0.5/'",
            "location.href = 'http://192.168.1.1/'",
            "location.href = 'http://172.16.0.2/'",
            "location.href = 'http://[::1]:5173/'",
            "location.href = 'file:///etc/passwd'",
            "location.href = 'javascript:alert(1)'",
            // Sink names are refused even when the URL is built from pieces
            // or uses a hostname that resolves to loopback.
            "location.href = 'http://' + '127' + '.0.0.1/admin'",
            "document.location.replace('//169.254.169.254/')",
            "window.open('https://example.com/')",
            "new URL('http://localtest.me/')",
            "location.href = 'http://0x7f000001/'",
        ] {
            assert!(
                validate_evaluate_script(script).is_err(),
                "{script} must be blocked"
            );
        }
        for script in [
            "document.querySelector('#a').textContent",
            "document.title",
            "window.__ready === true",
            "document.querySelectorAll('.item').length",
            "document.querySelectorAll('a[href^=\"https://\"]').length",
            // Words that merely *contain* a network token are not the
            // capability: match at identifier boundaries, not substrings.
            "const rows = await prefetchCache();",
            "document.body.innerText.includes('fetching')",
            "fetchDataFromCache(3)",
        ] {
            assert!(
                validate_evaluate_script(script).is_ok(),
                "{script} must be allowed"
            );
        }
    }
}

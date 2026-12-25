//! Persistent shell for the agent.
//!
//! The previous implementation spawned a fresh process per call, which meant
//! `cd build` did nothing, `export FOO=1` did not survive, and interactive tools
//! behaved differently than they do for a human. `portable-pty` was declared as
//! a dependency and never used.
//!
//! This implementation keeps one PTY per workspace, driven by a real login
//! shell. Commands are delimited with an unguessable sentinel and the exit code
//! is read back out of a status file, which is the only reliable way to get a
//! shell's exit status over a PTY — the shell does not report it on the wire.
//!
//! The one-shot path is kept as a fallback for the case where a PTY cannot be
//! spawned at all, so a missing PTY degrades to slightly worse behaviour rather
//! than to a broken tool.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use serde::Serialize;
use tokio::sync::Mutex;

use super::{Tool, ToolContext, ToolResult};

mod parsing;
mod sandbox;
mod session;
mod shell;
#[cfg(test)]
mod tests;

use parsing::*;
use sandbox::*;
pub use shell::detect_shell;
use shell::*;

const DEFAULT_MAX_WALL_CLOCK_MS: u64 = 30_000;
/// Hard ceiling on a single `terminal` call. Without it the model could ask for
/// `max_wall_clock_ms: 999999999` and park the Run (and its cancellation) for
/// days.
const MAX_WALL_CLOCK_MS: u64 = 600_000;
/// How much output to return. A runaway `yes` must not fill the context window.
const MAX_OUTPUT_BYTES: usize = 48 * 1024;
/// When output is capped, keep this much of the beginning (build progress,
/// the failing assertion's context) and spend the rest on the end, where stack
/// traces and the final error usually are.
const TRUNCATED_HEAD_BYTES: usize = 16 * 1024;
/// How many completed commands to retain. Each record can hold `MAX_OUTPUT_BYTES`
/// of output, so an unbounded history is an unbounded memory leak over a long
/// session.
const MAX_HISTORY: usize = 200;
/// Run scope for shells the user opened from the terminal pane. Distinct from
/// an agent Run's UUID so the two can never share `cd`/environment state.
const USER_SESSION_SCOPE: &str = "user";

pub struct TerminalTool {
    pub max_wall_clock_ms: u64,
    pub history: Arc<Mutex<Vec<TerminalCommand>>>,
    /// Live shells, keyed per (Run, directory) so concurrent Runs and projects
    /// do not share a `cd` or environment.
    sessions: Arc<Mutex<HashMap<String, Arc<ShellSession>>>>,
    /// In-flight streamed commands from the terminal pane, keyed by workspace
    /// root. The pane polls this state instead of blocking on `run`.
    user_runs: Arc<Mutex<HashMap<String, RunningUserCommand>>>,
    /// One poll mutex per workspace root. React StrictMode mounts the polling
    /// effect twice; serialising per workspace keeps that safe without holding
    /// the global `user_runs` map across `await`s.
    user_poll_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    /// When set, a new shell is started under the platform sandbox (macOS:
    /// `sandbox-exec` with writes confined to the workspace and temp dirs).
    /// Shared so a settings change reaches the registry's clone.
    sandbox: Arc<std::sync::atomic::AtomicBool>,
    /// Also deny network access inside the sandbox. Opt-in: package installs
    /// and test suites commonly need the network.
    sandbox_network: Arc<std::sync::atomic::AtomicBool>,
    /// Opt-in strict sandbox profile: macOS additionally denies reads of
    /// credential paths and blocks the network by default. The relaxed
    /// write-confinement profile stays the default for compatibility.
    sandbox_strict: Arc<std::sync::atomic::AtomicBool>,
}

/// Whether this machine can actually enforce the terminal sandbox.
///
/// Exposed to the settings pane so it can disable the toggle (and say why)
/// instead of accepting a setting that would silently run unsandboxed.
pub fn os_sandbox_available() -> bool {
    sandbox::sandbox_available()
}

pub fn os_sandbox_unavailable_reason() -> Option<&'static str> {
    sandbox::sandbox_unavailable_reason()
}

/// Documented developer escape hatch: `MIXD_UNSANDBOXED_TERMINAL=1` (also
/// `true`/`yes`) keeps shells unsandboxed for local debugging of tools that
/// cannot work under write confinement. It is never set by CI; the
/// `MIXD_REQUIRE_SANDBOX=1` test gate turns skipped sandbox checks into
/// failures regardless. The setting UI surfaces this state in `SandboxStatus`.
pub fn sandbox_escape_hatch_enabled() -> bool {
    matches!(std::env::var("MIXD_UNSANDBOXED_TERMINAL"), Ok(value)
        if matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

/// The default for a fresh install and for `TerminalTool::default()`.
///
/// On macOS and Linux, where the OS enforces filesystem write confinement,
/// shells start sandboxed whenever the platform mechanism is available. On
/// Windows the Job Object only confines the process tree (no filesystem
/// isolation), so the sandbox stays an explicit opt-in. The developer escape
/// hatch forces a fresh install unsandboxed and also overrides a previously
/// stored opt-in (see [`effective_sandbox_enabled`]).
pub fn sandbox_default_enabled() -> bool {
    sandbox_default_enabled_with(sandbox_escape_hatch_enabled(), os_sandbox_available())
}

/// The default with both decisions passed in explicitly.
///
/// Split out so the regression test can cover every branch without mutating
/// the process-global environment (which would race other tests).
fn sandbox_default_enabled_with(escape_hatch: bool, os_available: bool) -> bool {
    if escape_hatch {
        tracing::warn!(
            "MIXD_UNSANDBOXED_TERMINAL is set: terminal shells start without OS sandboxing"
        );
        return false;
    }
    // Windows deliberately stays opt-in: its Job Object does not confine
    // file writes at the OS level, so enabling it by default would overstate
    // the protection the setting actually provides.
    os_available && !cfg!(windows)
}

/// Resolve a *stored* `sandbox_terminal` value against the host and the escape
/// hatch. Every entry point (desktop, headless, serve, live settings save) must
/// call this instead of trusting the stored boolean: a setting written on a
/// machine that had bwrap installed must not claim isolation on one that does
/// not, and `MIXD_UNSANDBOXED_TERMINAL` must override an earlier opt-in.
pub fn effective_sandbox_enabled(stored: bool) -> bool {
    effective_sandbox_enabled_with(
        stored,
        sandbox_escape_hatch_enabled(),
        os_sandbox_available(),
    )
}

/// Pure form of [`effective_sandbox_enabled`] for tests.
fn effective_sandbox_enabled_with(stored: bool, escape_hatch: bool, os_available: bool) -> bool {
    if stored && escape_hatch {
        tracing::warn!("MIXD_UNSANDBOXED_TERMINAL overrides the stored terminal sandbox setting");
        return false;
    }
    stored && os_available
}

impl Default for TerminalTool {
    fn default() -> Self {
        Self {
            max_wall_clock_ms: DEFAULT_MAX_WALL_CLOCK_MS,
            history: Arc::new(Mutex::new(Vec::new())),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            user_runs: Arc::new(Mutex::new(HashMap::new())),
            user_poll_locks: Arc::new(Mutex::new(HashMap::new())),
            sandbox: Arc::new(std::sync::atomic::AtomicBool::new(sandbox_default_enabled())),
            sandbox_network: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            sandbox_strict: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }
}

impl TerminalTool {
    /// Turn the OS sandbox on or off. Takes effect for shells spawned after
    /// this call; an already-running shell keeps the profile it started with.
    pub fn set_sandbox(&self, enabled: bool) {
        self.sandbox
            .store(enabled, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn sandbox_enabled(&self) -> bool {
        self.sandbox.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Also deny network inside the sandbox. Takes effect for shells spawned
    /// after this call.
    pub fn set_sandbox_network(&self, enabled: bool) {
        self.sandbox_network
            .store(enabled, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn sandbox_network_enabled(&self) -> bool {
        self.sandbox_network
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Enable the strict profile for shells started after this call. It adds
    /// sensitive-read and network denials on macOS; elsewhere it is a no-op
    /// beyond the existing best-effort gates.
    pub fn set_sandbox_strict(&self, enabled: bool) {
        self.sandbox_strict
            .store(enabled, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn sandbox_strict_enabled(&self) -> bool {
        self.sandbox_strict
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Best-effort Windows gate shared by agent calls and every pane entry
    /// point. A Job Object confines the process tree but not the filesystem.
    fn windows_sandbox_reason(&self, command: &str) -> Option<&'static str> {
        if self.sandbox_enabled() && cfg!(windows) {
            windows_sandbox_denies_command(command)
        } else {
            None
        }
    }
}

/// One streamed command owned by the terminal pane.
#[derive(Clone)]
struct RunningUserCommand {
    command: String,
    cwd_marker: String,
    exit_marker: String,
    /// Raw-buffer offset captured before the command was written.
    base: usize,
    /// Size of the prompt-hook file when the command started. A larger file
    /// means the hook ran, i.e. the command exited.
    done_offset: u64,
    interrupted: bool,
    deadline: std::time::Instant,
    max_ms: u64,
    /// The status query has been typed; the shell is between the command and
    /// the exit marker.
    status_sent: bool,
    /// Command output captured before the status query, so the protocol lines
    /// never appear in the pane.
    pending_output: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UserShellStart {
    pub cwd: String,
    pub persistent: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct UserShellPoll {
    /// Output between the start and done markers, capped to the tail.
    pub output: String,
    pub done: bool,
    pub idle: bool,
    pub persistent: bool,
    pub exit_code: Option<i32>,
    pub cwd: Option<String>,
    /// The command the pane re-attached to after a tab switch.
    pub command: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TerminalCommand {
    pub command: String,
    pub args: Vec<String>,
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub finished_at: chrono::DateTime<chrono::Utc>,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// The working directory the command ran in, after any `cd`.
    pub cwd: Option<String>,
    /// True when the command ran in the persistent shell rather than a
    /// one-shot child process.
    pub persistent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellLaunchConfig {
    pub program: std::path::PathBuf,
    pub args: Vec<String>,
    pub is_posix: bool,
}

/// Detect the best available shell for the current platform (OpenCode style).
///
/// On Windows, Git Bash (or MSYS2/Scoop) is preferred so the LLM gets a consistent
/// POSIX environment (`ls`, `cat`, `grep`, `git`, etc.) rather than PowerShell syntax.
/// On macOS and Linux, the user's `$SHELL` or standard POSIX shells are used.
/// Can be overridden via the `MIX_SHELL` environment variable.
struct ShellSession {
    writer: Mutex<Box<dyn Write + Send>>,
    /// Everything the reader thread has seen so far.
    output: Arc<Mutex<Vec<u8>>>,
    /// The working directory the shell is in, tracked by echoing `pwd`.
    cwd: Arc<Mutex<String>>,
    id: String,
    /// Kill handle for the shell process. The reader thread owns the `Child`
    /// (it is the one calling `wait`), so the killer is cloned out of it and
    /// kept here: without it a timed-out command kept running for the rest of
    /// the session.
    killer: std::sync::Mutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    /// Windows only: kill-on-close Job Object holding the shell's process
    /// tree. Dropping/closing it terminates every descendant.
    #[cfg(windows)]
    sandbox_job: std::sync::Mutex<Option<SandboxJob>>,
    config: ShellLaunchConfig,
    /// True while a command owns this shell. Eviction must not kill a shell
    /// another Run is actively using.
    busy: std::sync::atomic::AtomicBool,
    /// Set once the first command has been written. Input sent before the
    /// login shell reaches its prompt is swallowed by Git Bash's startup on
    /// Windows, which then looks like a marker timeout.
    warmed: std::sync::atomic::AtomicBool,
    /// Duplicated master fd used to find the terminal's foreground process
    /// group and deliver SIGINT. `portable-pty` sets the slave to raw mode, so
    /// writing `\x03` alone does not raise the signal.
    #[cfg(unix)]
    interrupt_fd: std::sync::Mutex<Option<std::os::fd::OwnedFd>>,
    /// Directory holding the prompt-hook file and per-command exit-status
    /// files. Normally the process temp dir, but on Linux with a sandbox it
    /// is a private subdirectory of the workspace: bwrap (`--tmpfs /tmp`) and
    /// firejail (`--private-tmp`) give the shell a *different* /tmp, so files
    /// written there would be invisible to the polling parent process.
    status_dir: PathBuf,
    /// File appended to by the shell's prompt hook. The streaming terminal
    /// waits for a new line instead of pre-writing a completion script into
    /// stdin (an interactive command like `cat` would consume it).
    done_path: PathBuf,
    hook_ready: std::sync::atomic::AtomicBool,
}

/// Keep the end of a live terminal transcript.
///
/// Byte-oriented on purpose: this caps a raw output buffer, not a UI string, so
/// the char-oriented helpers in `mixd_core::redact` do not fit. `start` is
/// advanced to a char boundary so only whole UTF-8 sequences are kept.
fn tail_output(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("… [older output truncated] …\n{}", &text[start..])
}

/// Shell launch configuration for an interactive pane PTY.
///
/// Applies the same OS sandbox wrapper as the agent shell when requested; a
/// sandbox that cannot be built on this host is reported as `None` so the
/// caller can refuse instead of silently running unsandboxed.
pub fn pane_shell_config(
    root: &std::path::Path,
    sandbox: bool,
    deny_network: bool,
    strict: bool,
) -> Option<ShellLaunchConfig> {
    let config = detect_shell();
    if !sandbox {
        return Some(config);
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        sandboxed_shell_config(&config, root, deny_network, strict)
    }
    #[cfg(target_os = "windows")]
    {
        // Windows has no filesystem sandbox wrapper for the pane PTY (the
        // agent shell only confines its process tree with a Job Object). The
        // contract above promises `None` when a sandbox cannot be built, so
        // fail closed instead of silently starting an unsandboxed shell.
        let _ = (config, root, deny_network, strict);
        None
    }
}

pub fn truncate_to_char_boundary(text: &str, max_bytes: usize) -> &str {
    let mut cut = max_bytes.min(text.len());
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    &text[..cut]
}

/// The bytes written to the shell to start a streamed pane command.
///
/// POSIX shells expose `$?` directly. PowerShell's blocking protocol in
/// `session.rs` is the only other place that sets `$global:__mixd_rc`, and the
/// pane never runs that protocol — without this append the status query in
/// [`TerminalTool::poll_user_command`] would print an empty exit code.
fn user_command_line(command: &str, is_posix: bool) -> String {
    let mut line = command.to_string();
    if !line.ends_with('\n') {
        line.push('\n');
    }
    if !is_posix {
        line.push_str(
            "$global:__mixd_rc = if ($LASTEXITCODE -ne $null) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }\r\n",
        );
    }
    line
}

/// The post-command status query typed once the prompt hook has fired.
fn user_status_query(cwd_marker: &str, exit_marker: &str, is_posix: bool) -> String {
    if is_posix {
        format!(
            "__mixd_rc=$?; printf '\\n{}%s\\n{}%s\\n' \"$PWD\" \"$__mixd_rc\"\n",
            cwd_marker, exit_marker
        )
    } else {
        format!(
            "Write-Output \"{}$($ExecutionContext.SessionState.Path.CurrentLocation.Path)\"; Write-Output \"{}$global:__mixd_rc\"\r\n",
            cwd_marker, exit_marker
        )
    }
}

/// True when the prompt hook appended a new line since the command started.
fn prompt_hook_fired(path: &std::path::Path, done_offset: u64) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.len() > done_offset)
        .unwrap_or(false)
}

fn idle_user_poll() -> UserShellPoll {
    UserShellPoll {
        output: String::new(),
        done: true,
        idle: true,
        persistent: true,
        exit_code: None,
        cwd: None,
        command: None,
        error: None,
    }
}

#[async_trait]
impl Tool for TerminalTool {
    fn id(&self) -> &str {
        "terminal"
    }
    fn name(&self) -> &str {
        "Terminal"
    }
    fn description(&self) -> &str {
        "Run a shell command in the workspace. The shell is persistent: `cd`, environment \
         variables and shell state carry over between calls, so `cd src` followed by \
         `ls` works. Prefer `command` as a single string (`cargo test --workspace`) rather \
         than `args`; a bare executable with no shell features can use `args`. Use \
         action: \"send\" with `input` to type into an interactive program (a REPL, a \
         password prompt, `ssh`) that is already running in the same shell."
    }
    fn parameters(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["run", "send"],
                    "default": "run",
                    "description": "run: execute command. send: write input to the live shell and return new output."
                },
                "command": {
                    "type": "string",
                    "description": "Shell command, interpreted by the workspace shell (required for action: run)."
                },
                "input": {
                    "type": "string",
                    "description": "Text to send to the live shell (action: send). A trailing newline is added when missing."
                },
                "wait_ms": {
                    "type": "integer",
                    "default": 500,
                    "description": "How long to collect output after send (action: send), capped at 5000 ms."
                },
                "args": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Optional argv for a direct exec, bypassing the shell. `command` must be an executable path."
                },
                "cwd": {
                    "type": "string",
                    "description": "Optional subdirectory of the workspace to run in. Must stay inside the workspace root; anything outside is rejected."
                },
                "max_wall_clock_ms": { "type": "integer", "default": 30000 }
            }
        })
    }
    fn pattern_target(&self, args: &serde_json::Value) -> Option<String> {
        // `send` types `input` into the live shell, so a deny rule such as
        // "rm *" must match that text too instead of falling through to the
        // tool-level allow.
        if args.get("action").and_then(|v| v.as_str()) == Some("send") {
            return args
                .get("input")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
        }
        let command = args.get("command").and_then(|v| v.as_str())?;
        let extra: Vec<String> = args
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        if extra.is_empty() {
            Some(command.to_string())
        } else {
            Some(format!("{command} {}", extra.join(" ")))
        }
    }

    async fn invoke(
        &self,
        ctx: ToolContext,
        args: serde_json::Value,
    ) -> anyhow::Result<ToolResult> {
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("run")
            .to_string();
        let command = args
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let cmd_args: Vec<String> = args
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let max_ms = args
            .get("max_wall_clock_ms")
            .and_then(|v| v.as_u64())
            .filter(|ms| *ms > 0)
            .unwrap_or(if self.max_wall_clock_ms > 0 {
                self.max_wall_clock_ms
            } else {
                DEFAULT_MAX_WALL_CLOCK_MS
            })
            .min(MAX_WALL_CLOCK_MS);
        let workdir = match ctx.root_path.as_deref() {
            Some(root) => std::path::PathBuf::from(root),
            None => std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from(".")),
        };
        // Fail closed: an unresolvable workspace root is an error, never a
        // lexical fallback (the old `unwrap_or(workdir)` kept going on a
        // path an attacker had just replaced).
        let workdir = match canonicalize_portable(&workdir) {
            Ok(canon) => canon,
            Err(err) => {
                return Err(anyhow::anyhow!("workspace root not found: {}", err));
            }
        };

        // An explicit `cwd` must stay inside the workspace. Without this the
        // schema advertises a free directory pick while the shell happily
        // obliges with `/etc`.
        let session_dir = match args.get("cwd").and_then(|v| v.as_str()) {
            None => workdir.clone(),
            Some(requested) if requested.trim().is_empty() => workdir.clone(),
            Some(requested) => {
                // Strict resolution: the directory must already exist and
                // canonicalize cleanly. A missing path is rejected rather
                // than joined lexically, so a symlink swapped in between the
                // check and the `cd` cannot divert the session.
                let candidate = if std::path::Path::new(requested).is_absolute() {
                    std::path::PathBuf::from(requested)
                } else {
                    workdir.join(requested.trim_start_matches('/'))
                };
                let canon = match canonicalize_portable(&candidate) {
                    Ok(canon) => canon,
                    Err(_) => {
                        return Ok(ToolResult {
                            ok: false,
                            content: serde_json::json!({
                                "command": command,
                                "exit_code": null,
                                "cwd": workdir.to_string_lossy(),
                            }),
                            error: Some(
                                "cwd does not exist or is outside the workspace".to_string(),
                            ),
                        });
                    }
                };
                if !canon.starts_with(&workdir) {
                    return Ok(ToolResult {
                        ok: false,
                        content: serde_json::json!({
                            "command": command,
                            "exit_code": null,
                            "cwd": workdir.to_string_lossy(),
                        }),
                        error: Some("cwd is outside the workspace".to_string()),
                    });
                }
                canon
            }
        };

        if action == "send" {
            let input = args
                .get("input")
                .and_then(|v| v.as_str())
                .ok_or_else(|| anyhow::anyhow!("input is required for action: send"))?;
            // The sandbox's Job Object cannot confine the filesystem on
            // Windows, so the deny list is enforced here too: interactive
            // input reaches the same shell a `run` would.
            if let Some(reason) = self.windows_sandbox_reason(input) {
                return Ok(ToolResult {
                    ok: false,
                    content: serde_json::json!({
                        "cwd": session_dir.to_string_lossy(),
                    }),
                    error: Some(format!("terminal sandbox: {reason}")),
                });
            }
            let wait_ms = args
                .get("wait_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(500)
                .min(5_000);
            return Ok(self
                .send_input(
                    &workdir,
                    &session_dir,
                    &ctx.run_id.to_string(),
                    input,
                    wait_ms,
                )
                .await);
        }
        if command.trim().is_empty() {
            return Err(anyhow::anyhow!(
                "command is required for action: run (use action: send to type into a live shell)"
            ));
        }
        // Fail closed on Windows: the Job Object confines the process tree
        // but not the filesystem, so a sandboxed command naming a dangerous
        // system path is refused before any shell sees it.
        let full = if cmd_args.is_empty() {
            command.clone()
        } else {
            format!("{command} {}", cmd_args.join(" "))
        };
        if let Some(reason) = self.windows_sandbox_reason(&full) {
            return Ok(ToolResult {
                ok: false,
                content: serde_json::json!({
                    "command": command,
                    "exit_code": null,
                    "cwd": workdir.to_string_lossy(),
                }),
                error: Some(format!("terminal sandbox: {reason}")),
            });
        }
        let started = chrono::Utc::now();
        let (stdout, exit_code, cwd, persistent) = if cmd_args.is_empty() {
            self.run_in_shell(
                &workdir,
                &session_dir,
                &ctx.run_id.to_string(),
                &command,
                max_ms,
            )
            .await
        } else if self.sandbox_enabled() {
            // `args` means a direct exec, so state must not carry over. It still
            // has to go through the sandbox, or `terminal` with `args` would be
            // the one unconfined escape hatch in an otherwise sandboxed run.
            match sandboxed_exec(
                &command,
                &cmd_args,
                &workdir,
                self.sandbox_network_enabled(),
                self.sandbox_strict_enabled(),
            ) {
                Some((program, args)) => self.run_once(&session_dir, &program, &args, max_ms).await,
                None => {
                    return Ok(ToolResult {
                        ok: false,
                        content: serde_json::json!({
                            "command": command,
                            "exit_code": null,
                            "cwd": workdir.to_string_lossy(),
                        }),
                        error: Some("sandboxed exec unavailable on this platform".to_string()),
                    });
                }
            }
        } else {
            // `args` means a direct exec, so state must not carry over.
            self.run_once(&session_dir, &command, &cmd_args, max_ms)
                .await
        };
        let finished = chrono::Utc::now();

        let record = TerminalCommand {
            command: if cmd_args.is_empty() {
                command
            } else {
                format!("{} {}", command, cmd_args.join(" "))
            },
            args: cmd_args,
            started_at: started,
            finished_at: finished,
            exit_code,
            stdout: stdout.clone(),
            stderr: String::new(),
            cwd,
            persistent,
        };
        let ok = exit_code == Some(0);
        let payload = serde_json::to_value(&record).unwrap_or_else(|_| serde_json::json!({}));
        let err_msg = if ok {
            None
        } else {
            Some(match exit_code {
                Some(code) => format!("exit code {code}"),
                None => "command did not report an exit status".to_string(),
            })
        };
        self.remember(record).await;
        // A shell command can create or delete arbitrary files; the search
        // cache must not outlive it.
        crate::search::invalidate_walk_cache();
        Ok(ToolResult {
            ok,
            content: payload,
            error: err_msg,
        })
    }
}

/// Keep the live-PTY map bounded. Keys are per (Run, directory), so the map
/// grows with every Run rather than with the number of projects.
fn evict_excess_shells(sessions: &mut HashMap<String, Arc<ShellSession>>, keep: &str) {
    const MAX_SHELL_SESSIONS: usize = 24;
    while sessions.len() > MAX_SHELL_SESSIONS {
        let Some(victim) = sessions
            .iter()
            .find(|(k, session)| k.as_str() != keep && !session.is_busy())
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        if let Some(session) = sessions.remove(&victim) {
            // Dropping the Arc is not enough: the reader thread owns the
            // `Child` and would keep the login shell alive.
            if let Ok(mut killer) = session.killer.lock() {
                let _ = killer.kill();
            }
        }
    }
}

impl TerminalTool {
    /// Kill every live shell belonging to `run_id`.
    ///
    /// Dropping the dispatch future on cancellation does not signal the PTY:
    /// the command (e.g. `npm install`) kept running and the next Run reused a
    /// contaminated shell. The key format is `"{run_id}|{session_dir}"`.
    pub async fn cancel_run(&self, run_id: &str) {
        let prefix = format!("{run_id}|");
        let mut sessions = self.sessions.lock().await;
        let victims: Vec<String> = sessions
            .keys()
            .filter(|key| key.starts_with(&prefix))
            .cloned()
            .collect();
        for key in victims {
            if let Some(session) = sessions.remove(&key) {
                session.kill();
            }
        }
    }

    /// Get or create the persistent shell for this (Run, directory).
    ///
    /// A failed spawn is not cached: every later call would otherwise degrade
    /// permanently. `None` also means the PTY itself is unavailable, which the
    /// caller distinguishes from a sandbox failure via `sandbox_enabled`.
    async fn acquire_session(
        &self,
        session_dir: &std::path::Path,
        sandbox_root: &std::path::Path,
        run_scope: &str,
    ) -> Option<Arc<ShellSession>> {
        let key = format!("{run_scope}|{}", session_dir.to_string_lossy());
        let mut sessions = self.sessions.lock().await;
        match sessions.get(&key) {
            Some(existing) => Some(existing.clone()),
            None => {
                // A per-session nonce: the id feeds both the sentinel and the
                // exit-status file, and a replacement shell for the same
                // workspace used to inherit the orphaned one's path, so a late
                // `printf > status` overwrote the new command's code.
                static SESSION_SEQ: std::sync::atomic::AtomicU64 =
                    std::sync::atomic::AtomicU64::new(0);
                let session_id = format!(
                    "{}-{}-{}",
                    key.len(),
                    stable_hash(&key),
                    SESSION_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                );
                // `session_dir` may be a `cwd` subdirectory; the kernel sandbox
                // must cover the whole workspace, or a command could write
                // anywhere else under the project. Keep the session directory
                // only as the shell's starting cwd.
                let sandbox_root = self.sandbox_enabled().then_some(sandbox_root);
                let cwd_str = session_dir.to_string_lossy().to_string();
                let spawned = ShellSession::spawn(
                    &cwd_str,
                    &session_id,
                    sandbox_root,
                    self.sandbox_network_enabled(),
                    self.sandbox_strict_enabled(),
                );
                if let Some(session) = &spawned {
                    sessions.insert(key.clone(), session.clone());
                    evict_excess_shells(&mut sessions, &key);
                }
                spawned
            }
        }
    }

    /// Send a line to a live shell and return the output that arrived while
    /// waiting. This is what makes interactive tools (REPLs, `ssh`, prompts
    /// that read stdin) usable; `run` alone can only execute a whole command
    /// and wait for it to exit.
    async fn send_input(
        &self,
        project_root: &std::path::Path,
        session_dir: &std::path::Path,
        run_scope: &str,
        input: &str,
        wait_ms: u64,
    ) -> ToolResult {
        let Some(session) = self
            .acquire_session(session_dir, project_root, run_scope)
            .await
        else {
            return ToolResult {
                ok: false,
                content: serde_json::json!({ "cwd": session_dir.to_string_lossy() }),
                error: Some(
                    "no live shell is available for this workspace; run a command first"
                        .to_string(),
                ),
            };
        };
        // Match `run`: do not inject input into Git Bash before its startup
        // has produced the first prompt, or the shell may swallow it.
        session.ensure_warmed(5_000).await;
        // Same containment rule as `run`: a previous `cd` outside the project
        // must not become the directory an interactive command runs in.
        if !cwd_inside(&session.cwd().await, project_root) {
            let home = if session.config.is_posix {
                posix_path_expression(session_dir)
            } else {
                powershell_quote(&session_dir.to_string_lossy())
            };
            let cd_cmd = if session.config.is_posix {
                format!("cd {home}")
            } else {
                format!("Set-Location {home}")
            };
            let mut writer = session.writer.lock().await;
            if writer
                .write_all(format!("{cd_cmd}\n").as_bytes())
                .and_then(|_| writer.flush())
                .is_err()
            {
                return ToolResult {
                    ok: false,
                    content: serde_json::json!({}),
                    error: Some("could not move the shell back into the workspace".to_string()),
                };
            }
        }

        let before = session.output.lock().await.len();
        {
            let mut writer = session.writer.lock().await;
            // A caller-supplied newline is tolerated rather than doubled.
            let line = if input.ends_with('\n') {
                input.to_string()
            } else {
                format!("{input}\n")
            };
            if let Err(err) = writer
                .write_all(line.as_bytes())
                .and_then(|_| writer.flush())
            {
                return ToolResult {
                    ok: false,
                    content: serde_json::json!({}),
                    error: Some(format!("could not write to the shell: {err}")),
                };
            }
        }
        // There is no sentinel for free-form input, so the wait is bounded and
        // explicit. Five seconds is enough for a REPL banner or a password
        // prompt and short enough not to park the Run.
        tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
        let output = {
            let buffer = session.output.lock().await;
            buffer
                .get(before.min(buffer.len())..)
                .map(|bytes| String::from_utf8_lossy(bytes).to_string())
                .unwrap_or_default()
        };
        let output = strip_terminal_escape_sequences(&output);
        let cwd = session.cwd().await;
        ToolResult {
            ok: true,
            content: serde_json::json!({
                "output": truncate_to_char_boundary(&output, MAX_OUTPUT_BYTES),
                "cwd": cwd,
                "persistent": true,
            }),
            error: None,
        }
    }

    /// Get or create the persistent shell for this workspace and run `command`.
    ///
    /// `project_root` is the workspace boundary; `session_dir` is where this
    /// particular shell lives (the root or a validated `cwd` subdirectory). A
    /// previous turn's `cd /etc` must not leak into the next command, so a
    /// session found outside the project is steered back before running.
    async fn run_in_shell(
        &self,
        project_root: &std::path::Path,
        session_dir: &std::path::Path,
        run_scope: &str,
        command: &str,
        max_ms: u64,
    ) -> (String, Option<i32>, Option<String>, bool) {
        // One shell per (Run, directory), not per directory. Two Runs in the
        // same project used to share a `cd`/env state: a delegate or a second
        // conversation in another window could silently move the parent's
        // shell, and the parent's next command ran somewhere it did not expect.
        let key = format!("{run_scope}|{}", session_dir.to_string_lossy());
        let session = self
            .acquire_session(session_dir, project_root, run_scope)
            .await;
        let Some(session) = session else {
            // A sandbox was explicitly requested: degrading to an unsandboxed
            // one-shot child would quietly defeat the setting, so fail instead.
            if self.sandbox_enabled() {
                return (
                    "sandboxed shell unavailable: could not start a PTY under the sandbox"
                        .to_string(),
                    None,
                    Some(session_dir.to_string_lossy().to_string()),
                    false,
                );
            }
            // No PTY available: a one-shot child still runs the command.
            // Warn: this path loses shell state (`cd` does not persist) and
            // runs outside the sandbox-steering below, so callers must not
            // assume continuity here.
            tracing::warn!(workspace = %key, "no PTY available; running one-shot without persistent shell state");
            let shell_cfg = detect_shell();
            let (shell_cmd, shell_args) = if shell_cfg.is_posix {
                (
                    shell_cfg.program.to_string_lossy().to_string(),
                    vec!["-c".to_string(), command.to_string()],
                )
            } else {
                (
                    shell_cfg.program.to_string_lossy().to_string(),
                    vec![
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-Command".to_string(),
                        command.to_string(),
                    ],
                )
            };
            let (out, code, cwd, _) = self
                .run_once(session_dir, &shell_cmd, &shell_args, max_ms)
                .await;
            return (out, code, Some(cwd.unwrap_or_else(|| {
                // Sandbox boundary: the one-shot fallback has no live `$PWD`
                // to read back, so the workspace root is the only safe answer —
                // never the process CWD, which may be outside the project.
                tracing::warn!(workspace = %key, "one-shot fallback reported no cwd; using the workspace root");
                session_dir.to_string_lossy().to_string()
            })), false);
        };
        // A previous `cd` outside the project must not persist: steer the
        // shell back before running so turn N+1 does not execute in `/etc`
        // because turn N ended there. Both sides are canonicalized so a
        // symlinked `$PWD` cannot fake containment.
        if !cwd_inside(&session.cwd().await, project_root) {
            let home = if session.config.is_posix {
                posix_path_expression(session_dir)
            } else {
                powershell_quote(&session_dir.to_string_lossy())
            };
            let cd_cmd = if session.config.is_posix {
                format!("cd {home}")
            } else {
                format!("Set-Location -LiteralPath {home}")
            };
            // Best-effort: if the steer fails the timed-out/dead handling
            // below evicts the session anyway.
            let _ = session.run(&cd_cmd, max_ms.min(5_000)).await;
            // Re-validate after the steer: the cwd is re-read from the live
            // shell, so a racing `cd` cannot slip an escape past the check.
            if !cwd_inside(&session.cwd().await, project_root) {
                self.sessions.lock().await.remove(&key);
                session.kill();
                return (
                    format!(
                        "shell left the workspace; reset to {}",
                        session_dir.to_string_lossy()
                    ),
                    None,
                    Some(session_dir.to_string_lossy().to_string()),
                    true,
                );
            }
        }
        let fallback_cwd = session.cwd().await;
        match session.run(command, max_ms).await {
            Ok((out, code, cwd)) => (out, code, Some(cwd), true),
            Err(err) => {
                // The shell may simply be gone — `exit`, or a killed parent. A
                // cached dead session would time out on every later call, so
                // evict it and let the next call spawn a fresh one.
                self.sessions.lock().await.remove(&key);
                // Eviction has to stop the process too: on a timeout the child
                // is owned by the reader thread, which only ever `wait`s on it,
                // so the command would otherwise run indefinitely.
                session.kill();
                (err, None, Some(fallback_cwd), true)
            }
        }
    }

    /// Run a command typed by the user in the terminal pane.
    ///
    /// Uses the same persistent shell and sandbox as the agent, but a separate
    /// run scope (`user`) so a UI command cannot move the agent's `cd` or
    /// environment. The caller has already checked that `root` is a workspace
    /// the user explicitly opened.
    pub async fn run_user_command(
        &self,
        root: &str,
        command: &str,
        max_ms: u64,
    ) -> anyhow::Result<TerminalCommand> {
        let workdir = canonicalize_portable(std::path::Path::new(root))?;
        if !workdir.is_dir() {
            anyhow::bail!("workspace root is not a directory");
        }
        let command = command.trim();
        if command.is_empty() {
            anyhow::bail!("command is empty");
        }
        if let Some(reason) = self.windows_sandbox_reason(command) {
            anyhow::bail!("terminal sandbox: {reason}");
        }
        let max_ms = max_ms.clamp(1_000, MAX_WALL_CLOCK_MS);
        let started = chrono::Utc::now();
        let (stdout, exit_code, cwd, persistent) = self
            .run_in_shell(&workdir, &workdir, USER_SESSION_SCOPE, command, max_ms)
            .await;
        let record = TerminalCommand {
            command: command.to_string(),
            args: Vec::new(),
            started_at: started,
            finished_at: chrono::Utc::now(),
            exit_code,
            stdout,
            stderr: String::new(),
            cwd,
            persistent,
        };
        self.remember(record.clone()).await;
        // The pane runs in the same workspace as `grep`/`glob`. Without this
        // the user's `touch file` stayed invisible to search for the cache TTL.
        crate::search::invalidate_walk_cache();
        Ok(record)
    }

    /// Type into the user shell that a previous [`Self::run_user_command`]
    /// created (REPLs, prompts). Returns whatever arrived in `wait_ms`.
    pub async fn send_user_input(
        &self,
        root: &str,
        input: &str,
        wait_ms: u64,
    ) -> anyhow::Result<ToolResult> {
        let workdir = canonicalize_portable(std::path::Path::new(root))?;
        if !workdir.is_dir() {
            anyhow::bail!("workspace root is not a directory");
        }
        if let Some(reason) = self.windows_sandbox_reason(input) {
            anyhow::bail!("terminal sandbox: {reason}");
        }
        let result = self
            .send_input(
                &workdir,
                &workdir,
                USER_SESSION_SCOPE,
                input,
                wait_ms.min(5_000),
            )
            .await;
        crate::search::invalidate_walk_cache();
        Ok(result)
    }

    /// Start a command in the pane's persistent shell and return immediately.
    ///
    /// The command is wrapped in the same start/sentinel protocol as the
    /// blocking [`Self::run_user_command`], but the caller polls
    /// [`Self::poll_user_command`] for output. This is what makes a long build
    /// visible while it runs instead of after it finishes.
    pub async fn start_user_command(
        &self,
        root: &str,
        command: &str,
        max_ms: u64,
    ) -> anyhow::Result<UserShellStart> {
        let workdir = canonicalize_portable(std::path::Path::new(root))?;
        if !workdir.is_dir() {
            anyhow::bail!("workspace root is not a directory");
        }
        let command = command.trim();
        if command.is_empty() {
            anyhow::bail!("command is empty");
        }
        // The pane is another entry point into the same shell as `run`/`send`;
        // it must not skip the best-effort Windows sandbox gate.
        if let Some(reason) = self.windows_sandbox_reason(command) {
            anyhow::bail!("terminal sandbox: {reason}");
        }
        let key = workdir.to_string_lossy().to_string();
        if self.user_runs.lock().await.contains_key(&key) {
            anyhow::bail!("a command is already running in this workspace");
        }
        let session = self
            .acquire_session(&workdir, &workdir, USER_SESSION_SCOPE)
            .await
            .ok_or_else(|| anyhow::anyhow!("could not start a persistent shell"))?;
        session.ensure_warmed(5_000).await;
        session
            .ensure_done_hook(5_000)
            .await
            .map_err(anyhow::Error::msg)?;
        let base = session.buffer_len().await;
        let done_offset = std::fs::metadata(session.done_path())
            .map(|meta| meta.len())
            .unwrap_or(0);
        let nonce = uuid::Uuid::new_v4().as_simple().to_string();
        let cwd_marker = format!("__MIXD_CWD_{nonce}__");
        let exit_marker = format!("__MIXD_EXIT_{nonce}__");
        session.set_busy(true);
        let line = user_command_line(command, session.config.is_posix);
        if let Err(err) = session.write_raw(line.as_bytes()).await {
            session.set_busy(false);
            anyhow::bail!("could not write to the shell: {err}");
        }
        let max_ms = max_ms.clamp(1_000, MAX_WALL_CLOCK_MS);
        // The command has been written to the shared shell; a later `grep`
        // must not serve a file list captured before it ran.
        crate::search::invalidate_walk_cache();
        self.user_runs.lock().await.insert(
            key,
            RunningUserCommand {
                command: command.to_string(),
                cwd_marker,
                exit_marker,
                base,
                done_offset,
                interrupted: false,
                deadline: std::time::Instant::now() + std::time::Duration::from_millis(max_ms),
                max_ms,
                status_sent: false,
                pending_output: String::new(),
            },
        );
        Ok(UserShellStart {
            cwd: session.cwd().await,
            persistent: true,
        })
    }

    /// Poll the in-flight command. Safe to call after a tab switch: it returns
    /// `idle: true` when nothing is running, or re-attaches to the command.
    pub async fn poll_user_command(&self, root: &str) -> anyhow::Result<UserShellPoll> {
        let workdir = canonicalize_portable(std::path::Path::new(root))?;
        let key = workdir.to_string_lossy().to_string();
        // StrictMode double-poll protection lives in a per-workspace mutex, not
        // in the global map. The map is now held only for the few synchronous
        // instructions needed to clone/update one entry, never across an await.
        let poll_lock = {
            let mut locks = self.user_poll_locks.lock().await;
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _poll_guard = poll_lock.lock().await;
        let Some(mut state) = self.user_runs.lock().await.get(&key).cloned() else {
            return Ok(idle_user_poll());
        };
        let Some(session) = self
            .acquire_session(&workdir, &workdir, USER_SESSION_SCOPE)
            .await
        else {
            self.user_runs.lock().await.remove(&key);
            return Ok(UserShellPoll {
                output: String::new(),
                done: true,
                idle: false,
                persistent: false,
                exit_code: None,
                cwd: None,
                command: Some(state.command),
                error: Some("the shell is no longer running".to_string()),
            });
        };
        let (text, trimmed) = session.snapshot_from(state.base).await;
        if trimmed {
            state.base = 0;
        }

        // A new line in the hook file means the command exited. Only now is it
        // safe to type the status query: an interactive command would have
        // consumed it as stdin if it had been written up front.
        let hook_fired = prompt_hook_fired(session.done_path(), state.done_offset);
        if !state.status_sent && hook_fired {
            state.pending_output = text.clone();
            state.status_sent = true;
            let query = user_status_query(
                &state.cwd_marker,
                &state.exit_marker,
                session.config.is_posix,
            );
            if let Err(err) = session.write_raw(query.as_bytes()).await {
                self.user_runs.lock().await.remove(&key);
                session.set_busy(false);
                return Ok(UserShellPoll {
                    output: tail_output(&state.pending_output, MAX_OUTPUT_BYTES),
                    done: true,
                    idle: false,
                    persistent: false,
                    exit_code: None,
                    cwd: None,
                    command: Some(state.command),
                    error: Some(format!("could not read the exit status: {err}")),
                });
            }
        }

        if state.status_sent {
            if let Some((cwd, exit_code)) =
                parse_user_status(&text, &state.cwd_marker, &state.exit_marker)
            {
                *session.cwd.lock().await = cwd.clone();
                let output = state.pending_output.clone();
                self.user_runs.lock().await.remove(&key);
                session.clear_output().await;
                session.set_busy(false);
                self.remember(TerminalCommand {
                    command: state.command,
                    args: Vec::new(),
                    started_at: chrono::Utc::now(),
                    finished_at: chrono::Utc::now(),
                    exit_code: Some(exit_code),
                    stdout: output.clone(),
                    stderr: String::new(),
                    cwd: Some(cwd.clone()),
                    persistent: true,
                })
                .await;
                return Ok(UserShellPoll {
                    output: tail_output(&output, MAX_OUTPUT_BYTES),
                    done: true,
                    idle: false,
                    persistent: true,
                    exit_code: Some(exit_code),
                    cwd: Some(cwd),
                    command: None,
                    error: None,
                });
            }
        }

        if std::time::Instant::now() >= state.deadline {
            session.interrupt().await;
            self.user_runs.lock().await.remove(&key);
            let session_key = format!("{USER_SESSION_SCOPE}|{}", workdir.to_string_lossy());
            self.sessions.lock().await.remove(&session_key);
            session.kill();
            session.clear_output().await;
            let output = if state.pending_output.is_empty() {
                text
            } else {
                state.pending_output
            };
            return Ok(UserShellPoll {
                output: tail_output(&output, MAX_OUTPUT_BYTES),
                done: true,
                idle: false,
                persistent: false,
                exit_code: None,
                cwd: None,
                command: Some(state.command),
                error: Some(if state.interrupted {
                    "interrupted; the shell was reset".to_string()
                } else {
                    format!("timed out after {} ms; the shell was reset", state.max_ms)
                }),
            });
        }

        let output = if state.status_sent {
            state.pending_output.clone()
        } else {
            text
        };
        // Re-lock briefly to publish the updated state. A second poll of the
        // same workspace is still waiting on `_poll_guard`, so it will see this
        // version rather than a transiently missing entry.
        let mut runs = self.user_runs.lock().await;
        if let Some(slot) = runs.get_mut(&key) {
            *slot = state;
        }
        Ok(UserShellPoll {
            output: tail_output(&output, MAX_OUTPUT_BYTES),
            done: false,
            idle: false,
            persistent: true,
            exit_code: None,
            cwd: None,
            command: None,
            error: None,
        })
    }

    /// Send Ctrl-C to the foreground process of the pane's shell.
    pub async fn interrupt_user_command(&self, root: &str) -> anyhow::Result<()> {
        let workdir = canonicalize_portable(std::path::Path::new(root))?;
        let key = format!("{USER_SESSION_SCOPE}|{}", workdir.to_string_lossy());
        // Do not acquire: pressing stop on a workspace with no live shell must
        // not spawn a new one just to signal it.
        let root_key = workdir.to_string_lossy().to_string();
        let poll_lock = self
            .user_poll_locks
            .lock()
            .await
            .entry(root_key.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone();
        let _guard = poll_lock.lock().await;
        let session = self.sessions.lock().await.get(&key).cloned();
        if let Some(session) = session {
            // Bubblewrap's new session may not receive the PTY foreground signal.
            // Give the command a grace period, then let polling reset the shell.
            if cfg!(target_os = "linux") && self.sandbox_enabled() {
                if let Some(run) = self.user_runs.lock().await.get_mut(&root_key) {
                    run.interrupted = true;
                    run.deadline = run
                        .deadline
                        .min(std::time::Instant::now() + std::time::Duration::from_secs(2));
                }
            }
            session.interrupt().await;
        }
        Ok(())
    }

    /// Recent commands, newest last. Used by the terminal pane on first paint
    /// so reopening the panel does not look like a brand-new shell.
    pub async fn history(&self) -> Vec<TerminalCommand> {
        self.history.lock().await.clone()
    }

    async fn remember(&self, record: TerminalCommand) {
        let mut history = self.history.lock().await;
        history.push(record);
        if history.len() > MAX_HISTORY {
            let excess = history.len() - MAX_HISTORY;
            history.drain(..excess);
        }
    }

    /// Fallback / direct-exec path: one child process, no state carried over.
    ///
    /// Shares the `kill_on_drop(true)` + `timeout` shape with the app-side
    /// `run_git` (`app/src/commands/workspace.rs`): both must kill the child
    /// on timeout/drop and bound the wait, or a hung subprocess outlives the
    /// call. Keep the two in step; see the cross-reference there.
    async fn run_once(
        &self,
        workdir: &std::path::Path,
        command: &str,
        cmd_args: &[String],
        max_ms: u64,
    ) -> (String, Option<i32>, Option<String>, bool) {
        let output = tokio::process::Command::new(command)
            .args(cmd_args)
            .current_dir(workdir)
            // Without this a timed-out build keeps running and holds the lock.
            .kill_on_drop(true)
            .output();
        match tokio::time::timeout(std::time::Duration::from_millis(max_ms), output).await {
            Ok(Ok(out)) => {
                let mut combined = String::from_utf8_lossy(&out.stdout).to_string();
                if !out.stderr.is_empty() {
                    if !combined.is_empty() {
                        combined.push('\n');
                    }
                    combined.push_str(&String::from_utf8_lossy(&out.stderr));
                }
                (
                    truncate_output(&combined),
                    out.status.code(),
                    Some(workdir.to_string_lossy().to_string()),
                    false,
                )
            }
            Ok(Err(err)) => (
                err.to_string(),
                None,
                Some(workdir.to_string_lossy().to_string()),
                false,
            ),
            Err(_) => (
                format!("timed out after {max_ms} ms"),
                None,
                Some(workdir.to_string_lossy().to_string()),
                false,
            ),
        }
    }
}

/// A short stable hash, used only to make the PTY sentinel unguessable.
fn stable_hash(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x1000_0000_01b3);
    }
    hash
}

/// Single-quote a path for `cd`: the session directory comes from the
/// workspace root plus a validated `cwd`, but quoting still closes the
/// `'; rm -rf …` shape outright.
fn shell_quote(path: &str) -> String {
    format!("'{}'", path.replace('\'', "'\\''"))
}

fn powershell_quote(path: &str) -> String {
    format!("'{}'", path.replace('\'', "''"))
}

/// True when `cwd` (a live `$PWD` read back from the shell) resolves inside
/// `root`. Canonicalizes both sides so a symlinked cwd cannot fake
/// containment; an unresolvable cwd is treated as outside.
fn cwd_inside(cwd: &str, root: &std::path::Path) -> bool {
    let cwd_path = std::path::Path::new(cwd);
    if let Ok(canon) = canonicalize_portable(cwd_path) {
        return canon.starts_with(root);
    }
    // The cwd may have just been deleted from under the shell; fall back to
    // a lexical check rather than failing open or closed on a transient.
    cwd_path.starts_with(root)
}

/// Extract the cwd marker from the transcript tail.
///
/// The marker is emitted on its own line after the sentinel, but ConPTY may
/// wrap a long path (and PowerShell may prefix it with prompt/ANSI text). Join
/// the tail and strip escape sequences so a wrapped marker is still found.
fn cwd_from_transcript(text: &str, sentinel: &str, marker: &str) -> Option<String> {
    let sentinel_at = find_line(text, sentinel)?;
    let tail: String = text.lines().skip(sentinel_at + 1).collect();
    let tail = strip_terminal_escape_sequences(&tail);

    // The echoed wrapper script may also contain the marker text. Scan every
    // occurrence and accept the first one that parses as an absolute path.
    let mut rest = tail.as_str();
    while let Some(at) = rest.find(marker) {
        let candidate = &rest[at..];
        if let Some(path) = cwd_marker_path(candidate, marker) {
            return Some(path);
        }
        rest = &rest[at + marker.len()..];
    }
    None
}

/// Extract a live absolute cwd from a PTY line. The echoed `printf` command
/// also contains the marker text, so reject its non-path payload rather than
/// mistaking it for the result line.
fn cwd_marker_path(line: &str, marker: &str) -> Option<String> {
    let line = line.trim();
    let marker_at = line.find(marker)?;
    let rest = &line[marker_at + marker.len()..];
    let end = rest.rfind("__")?;
    let path = &rest[..end];
    std::path::Path::new(path)
        .is_absolute()
        .then(|| path.to_string())
}

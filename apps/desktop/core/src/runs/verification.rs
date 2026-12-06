//! Strict verification gating for destructive tool calls.
//!
//! After a write or a delete, the agent should read the result back before it
//! concludes anything. This module records which operations left an unconfirmed
//! effect and decides whether a confirming read is still outstanding.
//!
//! The ledger is keyed by the *target* of the effect (a path, or a shell
//! command), not by the tool name. Keying on the tool meant editing `a.rs` and
//! `b.rs` left a single `edit` entry, so reading `a.rs` back cleared the gate
//! for `b.rs` too. A confirming read now clears only the targets it actually
//! covers.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerificationGate {
    pub phase: String,
    pub required_tools: Vec<String>,
}

/// Who ran a command that was reported to the ledger.
///
/// Only [`CommandProvenance::Engine`] may unlock the check gate. A model can
/// type `pnpm test`, `pnpm test --help`, or even `echo pnpm test` into the
/// terminal; none of those proves the engine actually ran the project's check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandProvenance {
    /// The engine's own auto-verify dispatch of `verify_command`.
    Engine,
    /// A `terminal` Tool call issued by the model.
    Model,
}

impl CommandProvenance {
    /// Stable checkpoint spelling (serde snake_case would give the same).
    pub fn label(self) -> &'static str {
        match self {
            Self::Engine => "engine",
            Self::Model => "model",
        }
    }
}

/// The source of a recorded command.
///
/// A borrowed `&str` is command *text read from a model Tool call*, so it is
/// `Model`. An owned `String` is a command the engine copied out of its own
/// configuration and dispatched itself, so it is `Engine`. Keeping the default
/// on the borrowed form means a model-issued command can never accidentally
/// unlock the gate when a caller forgets to name a provenance.
pub trait CommandSource {
    fn command_text(&self) -> &str;
    fn provenance(&self) -> CommandProvenance;
}

impl CommandSource for str {
    fn command_text(&self) -> &str {
        self
    }
    fn provenance(&self) -> CommandProvenance {
        CommandProvenance::Model
    }
}

impl CommandSource for String {
    fn command_text(&self) -> &str {
        self.as_str()
    }
    fn provenance(&self) -> CommandProvenance {
        CommandProvenance::Engine
    }
}

impl<T: CommandSource + ?Sized> CommandSource for &T {
    fn command_text(&self) -> &str {
        (*self).command_text()
    }
    fn provenance(&self) -> CommandProvenance {
        (*self).provenance()
    }
}

/// Commands whose bare name makes a `terminal` call destructive. Kept in step
/// with the dangerous-command set in `tools::risk`.
const DESTRUCTIVE_COMMANDS: &[&str] = &[
    "rm", "rmdir", "mv", "dd", "mkfs", "chmod", "chown", "chgrp", "kill", "pkill", "killall",
    "truncate", "shred", "tee", "unlink",
];

/// `git` subcommands that destroy worktree/index state. The command name is
/// matched on a token boundary (skipping global flags such as `--no-pager`),
/// so `git --no-pager reset` is caught without flagging `echo git reset`.
const DESTRUCTIVE_GIT: &[&str] = &["reset", "clean", "checkout", "restore"];

#[derive(Default)]
pub struct VerificationLedger {
    /// Outstanding effects, each mapped to the human-readable reason the effect
    /// is destructive. Keyed by target so unrelated paths stay independent.
    outstanding: HashMap<String, String>,
    /// Targets that have actually been read back. Kept as a set so a mutation
    /// can re-arm a previously confirmed target: clearing is always the
    /// intersection `outstanding ∩ confirmed`, never `outstanding.clear()`.
    confirmed: HashSet<String>,
    /// Workspace root, when the caller has one. Used only to make absolute and
    /// relative spellings of the same file produce one ledger key; the ledger
    /// itself never touches the filesystem, so it stays unit-testable.
    root: Option<std::path::PathBuf>,
    last_reason: Option<String>,
    /// The project's own check (`cargo test`, `pnpm test`, …). `None` disables
    /// the second gate entirely: with nothing configured there is nothing to
    /// run, and demanding a check that does not exist would stall every run.
    verify_command: Option<String>,
    /// Paths changed since the last successful `verify_command`. This is the
    /// second, independent question from `outstanding`: that one asks "did you
    /// read the effect back?", this one asks "did you run the project's own
    /// check?". A file can be read back correctly and still be broken.
    unverified: std::collections::BTreeSet<String>,
    /// Provenance of the command that last cleared the check gate, exposed so
    /// callers and tests can prove a model-issued command never forged it.
    verified_by: Option<CommandProvenance>,
}

impl VerificationLedger {
    /// A ledger that also gates on the project's verification command.
    pub fn new(verify_command: Option<String>) -> Self {
        Self {
            verify_command: verify_command.filter(|cmd| !cmd.trim().is_empty()),
            ..Default::default()
        }
    }

    /// The configured check, for the repair message and the event payload.
    pub fn verify_command(&self) -> Option<&str> {
        self.verify_command.as_deref()
    }

    /// Bind a workspace root so absolute/relative spellings of one file share a
    /// key. Called by the engine at construction; tests can leave it unset.
    pub fn with_root(mut self, root: Option<&str>) -> Self {
        self.root = root
            .map(std::path::PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty());
        self
    }

    /// Lexically normalise a path into a stable ledger key.
    ///
    /// The fingerprint and snapshot paths use `normalize_tool_path`; the ledger
    /// used to compare raw strings, so `edit ./a.rs` followed by
    /// `files read a.rs` left `path:./a.rs` outstanding forever and the run
    /// concluded unverified. `lexical_clean` is already used for shell write
    /// targets, so the two spellings now agree without any I/O.
    fn key_path(&self, path: &str) -> String {
        let slashed = path.replace('\\', "/");
        let normalised = lexical_clean(std::path::Path::new(&slashed));
        // On Windows a slash-prefixed path such as `/workspace/a.rs` is
        // *rooted* but `Path::is_absolute()` is false without a drive prefix.
        // Check the normalised spelling so backslashes cannot disagree with
        // the path the key is actually built from.
        let rooted = slashed.starts_with('/') || normalised.is_absolute();
        let key = if rooted {
            match self.root.as_deref().map(lexical_clean) {
                Some(root) => normalised
                    .strip_prefix(&root)
                    .unwrap_or(&normalised)
                    .to_path_buf(),
                None => normalised,
            }
        } else {
            normalised
        };
        key.to_string_lossy().replace('\\', "/")
    }

    /// The normalised `path:` key of a call's path argument, if it has one.
    fn path_key(&self, args: &serde_json::Value) -> Option<String> {
        path_arg(args).map(|path| format!("path:{}", self.key_path(path)))
    }

    /// The normalised effect key for a destructive call.
    fn effect_key_for(&self, tool: &str, args: &serde_json::Value) -> String {
        match tool {
            "terminal" => format!("cmd:{}", terminal_input(args).trim()),
            _ => self
                .path_key(args)
                .unwrap_or_else(|| effect_key(tool, args)),
        }
    }

    /// Record that a file was changed, which re-arms the check gate.
    ///
    /// Called only for changes the agent made deliberately through `edit` or
    /// `files.write` — not for whatever a shell command happened to touch. A
    /// command that rewrites files (`cargo fmt`, `npm install`) would otherwise
    /// re-arm the gate that running that very command is supposed to clear, and
    /// the run could never finish.
    pub fn note_mutation(&mut self, path: &str) {
        if self.verify_command.is_none() || path.is_empty() {
            return;
        }
        self.unverified.insert(self.key_path(path));
    }

    /// Record a shell command that ran.
    ///
    /// A successful run confirms a destructive effect keyed by that very
    /// command: an un-scoped `grep` used to clear *every* outstanding `cmd:`
    /// effect, which let a run conclude after an unrelated read. Only
    /// re-running the exact command is accepted as its read-back, regardless of
    /// who ran it.
    ///
    /// The *check gate* is stricter: only the engine's own auto-verify dispatch
    /// of the configured command may clear it. A model-issued terminal call is
    /// never enough — `pnpm test --help` and `echo pnpm test` used to satisfy
    /// it, and even a genuine `pnpm test` typed by the model is not proof that
    /// the engine ran the check. See [`CommandSource`] for how provenance is
    /// carried without changing the engine's call sites.
    pub fn note_command<S: CommandSource + ?Sized>(&mut self, command: &S, exit_ok: bool) {
        self.record_command(command.command_text(), exit_ok, command.provenance());
    }

    /// Explicit form of [`Self::note_command`] for callers that know who ran
    /// the command and want to name it rather than rely on [`CommandSource`].
    pub fn record_command(&mut self, command: &str, exit_ok: bool, provenance: CommandProvenance) {
        if !exit_ok {
            return;
        }
        let text = command;
        let key = format!("cmd:{}", text.trim());
        self.confirmed.insert(key.clone());
        self.outstanding.remove(&key);

        let Some(configured) = self.verify_command.as_deref() else {
            return;
        };
        // Explicitly reject commands that do not execute anything, even though
        // the provenance check below rejects every model command anyway. This
        // keeps the forgery shapes documented next to the rule they defeat.
        if is_non_executing_wrapper(text) {
            return;
        }
        if provenance != CommandProvenance::Engine {
            return;
        }
        // The engine runs the configured command verbatim, so only exact argv
        // token equality counts. Prefixes (`cd x && …`), suffixes (`--help`)
        // and lookalike scripts (`pnpm test:unit`) must not satisfy it.
        if !exact_argv_match(text, configured) {
            return;
        }
        self.unverified.clear();
        self.verified_by = Some(CommandProvenance::Engine);
    }

    /// Provenance of the command that last cleared the check gate.
    pub fn verified_by(&self) -> Option<CommandProvenance> {
        self.verified_by
    }

    /// Stable label for persisting provenance in a checkpoint.
    pub fn provenance_label(&self) -> Option<&'static str> {
        self.verified_by.map(CommandProvenance::label)
    }

    /// Inverse of [`CommandProvenance::label`], for checkpoint restore.
    pub fn parse_provenance(label: Option<&str>) -> Option<CommandProvenance> {
        match label {
            Some("engine") => Some(CommandProvenance::Engine),
            Some("model") => Some(CommandProvenance::Model),
            _ => None,
        }
    }

    /// Paths already confirmed by a read, sorted for a stable checkpoint.
    pub fn confirmed(&self) -> Vec<String> {
        let mut out: Vec<String> = self.confirmed.iter().cloned().collect();
        out.sort();
        out
    }

    /// Workspace root as a persisted string.
    pub fn root(&self) -> Option<String> {
        self.root.as_ref().map(|p| p.to_string_lossy().into_owned())
    }

    /// Restore the ledger captured in a checkpoint. Only a checkpoint may set
    /// these fields directly — live calls must still go through `record_command`.
    #[allow(clippy::too_many_arguments)]
    pub fn restore_from(
        &mut self,
        outstanding: std::collections::HashMap<String, String>,
        confirmed: Vec<String>,
        root: Option<String>,
        last_reason: Option<String>,
        verify_command: Option<String>,
        unverified: Vec<String>,
        verified_by: Option<CommandProvenance>,
    ) {
        self.outstanding = outstanding;
        self.confirmed = confirmed.into_iter().collect();
        self.root = root.filter(|r| !r.is_empty()).map(std::path::PathBuf::from);
        self.last_reason = last_reason;
        if let Some(command) = verify_command.filter(|c| !c.trim().is_empty()) {
            self.verify_command = Some(command);
        }
        self.unverified = unverified.into_iter().collect();
        self.verified_by = verified_by;
    }

    /// `true` when a change is still waiting for the project's check.
    pub fn needs_verification(&self) -> bool {
        self.verify_command.is_some() && !self.unverified.is_empty()
    }

    /// The changed paths still waiting for a check, sorted.
    pub fn unverified(&self) -> Vec<String> {
        self.unverified.iter().cloned().collect()
    }

    /// Returns `true` when the call is destructive and therefore needs a
    /// confirming read before the run may conclude.
    pub fn requires_confirmation(&mut self, tool: &str, args: &serde_json::Value) -> bool {
        let Some(reason) = destructive_reason(tool, args) else {
            return false;
        };
        // A batch `edit` carries its targets in `edits`, not in `path`. Keying
        // the whole call on `path` produced one `path:` (empty) entry, which
        // reading either file could never clear — the run then failed
        // verification no matter how correct the edit was. Arm every target so
        // a confirming read clears exactly what it covers.
        let targets = mutated_paths(tool, args);
        let keys: Vec<String> = if targets.is_empty() {
            vec![self.effect_key_for(tool, args)]
        } else {
            targets
                .into_iter()
                .map(|path| format!("path:{}", self.key_path(&path)))
                .collect()
        };
        for key in keys {
            self.outstanding.insert(key.clone(), reason.clone());
            // Re-arming a target invalidates any earlier read of it. Without
            // this, `read a.rs` → `edit a.rs` would inherit the first read's
            // confirmation and let the run conclude unverified.
            self.confirmed.remove(&key);
        }
        self.last_reason = Some(reason);
        true
    }

    /// A confirming read clears only the target(s) it actually covers.
    ///
    /// A read that names a path covers exactly that path — mirroring
    /// [`mutated_paths`] / [`path_arg`]. An un-scoped read (a bare `grep`, a
    /// fetch, a search) cannot pin a file, so it must never clear a path
    /// target. It must not clear command-keyed shell effects either: that used
    /// to confirm every outstanding destructive command with one unrelated
    /// read. Those are confirmed only by re-running the exact command via
    /// [`Self::note_command`].
    pub fn confirm(&mut self, tool: &str, args: &serde_json::Value) {
        if !is_read_tool(tool) {
            return;
        }
        if tool == "files"
            && !matches!(
                args.get("action").and_then(|v| v.as_str()).unwrap_or(""),
                "read" | "list"
            )
        {
            return;
        }
        if tool == "knowledge" && args.get("action").and_then(|v| v.as_str()) != Some("search") {
            return;
        }
        let Some(key) = self.path_key(args) else {
            return;
        };
        self.confirmed.insert(key);
        // Intersection, not a wholesale clear.
        self.outstanding
            .retain(|key, _| !self.confirmed.contains(key));
    }

    pub fn is_blocked(&self) -> bool {
        !self.outstanding.is_empty()
    }

    pub fn outstanding(&self) -> Vec<String> {
        let mut out: Vec<String> = self.outstanding.keys().cloned().collect();
        out.sort();
        out
    }

    /// Full effect-key → reason map, for checkpoint persistence.
    pub fn outstanding_map(&self) -> std::collections::HashMap<String, String> {
        self.outstanding.clone()
    }

    pub fn last_reason(&self) -> Option<String> {
        self.last_reason.clone()
    }
}

fn path_arg(args: &serde_json::Value) -> Option<&str> {
    args.get("path").and_then(|v| v.as_str())
}

fn command_arg(args: &serde_json::Value) -> Option<&str> {
    args.get("command").and_then(|v| v.as_str())
}

/// The text a `terminal` call actually feeds to the shell.
///
/// `action: "send"` types `input` into the live shell, so permission patterns
/// and destructive detection must look at it instead of the absent `command`.
pub fn terminal_input(args: &serde_json::Value) -> &str {
    if args.get("action").and_then(|v| v.as_str()) == Some("send") {
        args.get("input").and_then(|v| v.as_str()).unwrap_or("")
    } else {
        command_arg(args).unwrap_or("")
    }
}

/// A stable key for the effect a destructive call leaves behind.
fn effect_key(tool: &str, args: &serde_json::Value) -> String {
    match tool {
        "terminal" => format!("cmd:{}", terminal_input(args)),
        _ => format!("path:{}", path_arg(args).unwrap_or_default()),
    }
}

/// Exact argv-token equality between a command and the configured check.
///
/// The engine dispatches `verify_command` verbatim, so there is no reason to
/// tolerate a prefix, a suffix or a different script name: `pnpm test --help`
/// must not satisfy `pnpm test`, and `pnpm test:unit` must not either.
fn exact_argv_match(command: &str, configured: &str) -> bool {
    let command: Vec<&str> = command.split_whitespace().collect();
    let configured: Vec<&str> = configured.split_whitespace().collect();
    !configured.is_empty() && command == configured
}

/// A command that prints its argument instead of executing it, or asks a tool
/// for help/version output. These are the classic ways to make a verification
/// gate believe a check ran: `echo pnpm test`, `pnpm test --help`,
/// `pnpm test --version`. Rejected independently of provenance so the rule
/// survives future changes to how commands are recorded.
fn is_non_executing_wrapper(command: &str) -> bool {
    let tokens: Vec<&str> = command.split_whitespace().collect();
    let Some(first) = tokens.first() else {
        return true;
    };
    if matches!(
        first.trim_matches(|c: char| matches!(c, '\'' | '"' | '`')),
        "echo" | "printf" | "print" | "cat" | "#"
    ) {
        return true;
    }
    tokens.iter().any(|token| {
        matches!(
            token.trim_matches(|c: char| matches!(c, '\'' | '"' | '`')),
            "-h" | "--help" | "-V" | "--version"
        )
    })
}

/// Files a Tool call changed, so the engine can arm the check gate.
///
/// `edit` may carry a batch of `edits` entries, so this returns a list rather
/// than one path; `files` only counts its mutating actions, because a `read`
/// that armed the gate would leave the run permanently unable to finish.
pub fn mutated_paths(tool: &str, args: &serde_json::Value) -> Vec<String> {
    match tool {
        "edit" => {
            if let Some(batch) = args.get("edits").and_then(|v| v.as_array()) {
                return batch
                    .iter()
                    .filter_map(|entry| entry.get("path").and_then(|v| v.as_str()))
                    .map(str::to_string)
                    .collect();
            }
            path_arg(args).map(str::to_string).into_iter().collect()
        }
        "files" => match args.get("action").and_then(|v| v.as_str()).unwrap_or("") {
            "write" | "create" | "delete" | "append" => {
                path_arg(args).map(str::to_string).into_iter().collect()
            }
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

/// The exit status a `terminal` Tool result reported, when it reported one.
pub fn exit_code_of(result: &serde_json::Value) -> Option<i64> {
    result.get("exit_code").and_then(serde_json::Value::as_i64)
}

/// Human-readable reason a call is destructive, or `None` when it is not.
pub fn destructive_reason(tool: &str, args: &serde_json::Value) -> Option<String> {
    match tool {
        "files" => match args.get("action").and_then(|v| v.as_str()).unwrap_or("") {
            "delete" => Some("files.delete removed content".to_string()),
            "write" => Some("files.write replaced a whole file".to_string()),
            _ => None,
        },
        "edit" => Some("edit changed a file on disk".to_string()),
        "terminal" => shell_destructive_reason(terminal_input(args)),
        _ => None,
    }
}

/// Light shell tokenization for destructive-command detection.
///
/// Segments are split at `;`, `&&`, `||`, `|`, `&` and newlines; quotes keep
/// their contents in one token so `python -c "os.remove(...)"` is not split at
/// the inner punctuation. This is deliberately not a shell parser: it only
/// needs a command name and its flags, and must never execute anything.
fn shell_segments(command: &str) -> Vec<Vec<String>> {
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut token = String::new();
    let mut quote: Option<char> = None;
    let mut in_token = false;
    let mut escaped = false;
    let flush = |current: &mut Vec<String>, token: &mut String, in_token: &mut bool| {
        if *in_token || !token.is_empty() {
            current.push(std::mem::take(token));
            *in_token = false;
        }
    };
    for ch in command.chars() {
        if escaped {
            token.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(active) = quote {
            if ch == active {
                quote = None;
            } else {
                token.push(ch);
            }
            continue;
        }
        match ch {
            '\'' | '"' | '`' => {
                quote = Some(ch);
                in_token = true;
            }
            c if c.is_whitespace() => flush(&mut current, &mut token, &mut in_token),
            ';' | '|' | '&' | '\n' => {
                flush(&mut current, &mut token, &mut in_token);
                if !current.is_empty() {
                    segments.push(std::mem::take(&mut current));
                }
            }
            '>' | '<' => {
                flush(&mut current, &mut token, &mut in_token);
                current.push(ch.to_string());
            }
            c => {
                token.push(c);
                in_token = true;
            }
        }
    }
    flush(&mut current, &mut token, &mut in_token);
    if !current.is_empty() {
        segments.push(current);
    }
    segments
}

/// Destructive form in one shell segment, matching a command *name* rather than
/// a substring (`echo rm -rf /` must not be flagged, `rm -r` must be).
fn segment_destructive_reason(tokens: &[String]) -> Option<String> {
    // Skip environment assignments, wrappers (`env`, `sudo`) and leading
    // global options, but never `echo` — text mentioning a command is not that
    // command.
    const WRAPPERS: &[&str] = &[
        "sudo", "doas", "pkexec", "env", "command", "nice", "nohup", "xargs",
    ];
    let mut index = 0usize;
    while index < tokens.len()
        && (tokens[index].contains('=')
            || WRAPPERS.contains(&tokens[index].as_str())
            || (tokens[index].starts_with('-') && !tokens[index].starts_with("--")))
    {
        index += 1;
    }
    let exe = tokens.get(index)?.as_str();
    let rest = &tokens[index + 1..];

    if DESTRUCTIVE_COMMANDS.contains(&exe) {
        return Some(format!("destructive command ({exe})"));
    }
    if matches!(exe, "python" | "python3" | "py") && rest.iter().any(|t| t == "-c" || t == "-C") {
        let script = rest.join(" ");
        if script.contains("os.remove")
            || script.contains("os.unlink")
            || script.contains("shutil.rmtree")
            || script.contains("unlink(")
        {
            return Some("scripted delete".to_string());
        }
    }
    if matches!(exe, "sed" | "perl")
        && rest.iter().any(|t| {
            let t = t.as_str();
            t == "-i" || (t.starts_with("-i") && t.len() > 2) || t == "--in-place"
        })
    {
        return Some(format!("in-place edit ({exe})"));
    }
    if exe == "find" {
        if rest.iter().any(|t| t == "-delete" || t == "--delete") {
            return Some("find -delete".to_string());
        }
        if rest.windows(2).any(|w| {
            w[0] == "-exec"
                && matches!(
                    w[1].as_str(),
                    "rm" | "unlink" | "shred" | "/bin/rm" | "/usr/bin/rm"
                )
        }) {
            return Some("find -exec rm".to_string());
        }
    }
    if exe == "git" {
        // `git --no-pager reset` is the same wipe as `git reset --hard`.
        let sub = rest
            .iter()
            .find(|t| !t.starts_with('-') && !t.contains('='))
            .map(String::as_str)
            .unwrap_or("");
        if DESTRUCTIVE_GIT.contains(&sub) {
            return Some(format!("destructive git command ({sub})"));
        }
        if sub == "branch" && rest.iter().any(|t| t == "-D" || t == "-d") {
            return Some("destructive git command (branch -d)".to_string());
        }
        if sub == "push"
            && rest
                .iter()
                .any(|t| t == "--force" || t == "-f" || t.starts_with("--force-with-lease"))
        {
            return Some("destructive git command (push --force)".to_string());
        }
    }
    None
}

/// Detect a destructive shell command without the substring false positives of
/// the previous fragment list (where `"rm "` matched `"confirm "`).
pub fn shell_destructive_reason(command: &str) -> Option<String> {
    // File-descriptor duplication (`2>&1`, `&>`) is the common redirection that
    // is *not* a write to a file, so scrub it before looking for `>`.
    let scrubbed = command.replace("2>&1", " ").replace("&>", " ");
    if scrubbed.contains(">>") || scrubbed.contains('>') {
        return Some("shell output redirection".to_string());
    }
    for segment in shell_segments(command) {
        if let Some(reason) = segment_destructive_reason(&segment) {
            return Some(reason);
        }
    }
    None
}

/// Privilege-escalation prefixes, which the app never runs.
///
/// `files`, `edit`, `glob` and `grep` are confined to the workspace, but a
/// shell command is not: it can `cd /` and write anywhere the user can. This
/// cannot be fixed by confinement without a sandbox, so the next best thing is
/// to notice the two shapes that actually matter — a write outside the
/// workspace, and an escalation wrapper — and surface them for approval.
const ESCALATION_COMMANDS: &[&str] = &["sudo", "doas", "pkexec", "su"];

/// A privilege-escalation command inside `command`, if any.
pub fn shell_escalation(command: &str) -> Option<String> {
    for raw in command
        .split(|c: char| c.is_whitespace() || matches!(c, ';' | '|' | '&' | '(' | ')' | '{' | '}'))
    {
        let token = raw.trim_matches(|c: char| matches!(c, '\'' | '"' | '`' | '$'));
        if ESCALATION_COMMANDS.contains(&token) {
            return Some(token.to_string());
        }
    }
    None
}

/// The path a write target points at, resolved against `root`.
///
/// Returns `None` for a target that cannot be judged — `~` expansion, a shell
/// variable, a bare `&1`-style descriptor — because guessing there produces
/// more false alarms than findings.
fn resolve_shell_path(target: &str, root: &std::path::Path) -> Option<std::path::PathBuf> {
    let target = target
        .trim()
        .trim_matches(|c: char| matches!(c, '\'' | '"'));
    if target.is_empty() || target.starts_with('~') || target.starts_with('$') {
        return None;
    }
    if matches!(
        target,
        "&1" | "&2" | "-" | "/dev/null" | "/dev/stdout" | "/dev/stderr"
    ) {
        return None;
    }
    let path = std::path::Path::new(target);
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    };
    Some(lexical_clean(&absolute))
}

/// Drop `.` and resolve `..` without touching the filesystem.
///
/// `canonicalize` cannot be used on a target that does not exist yet, and a
/// write target usually does not.
fn lexical_clean(path: &std::path::Path) -> std::path::PathBuf {
    let mut out = std::path::PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// File targets a shell command writes to: redirections and `tee` arguments.
fn write_targets(command: &str) -> Vec<String> {
    let mut targets = Vec::new();
    let mut chars = command.chars().peekable();
    let mut token = String::new();
    let mut after_tee = false;
    while let Some(c) = chars.next() {
        if c == '>' {
            // `>>` is the same target as `>`.
            if chars.peek() == Some(&'>') {
                chars.next();
            }
            let mut target = String::new();
            for next in chars.by_ref() {
                if next.is_whitespace() {
                    if !target.is_empty() {
                        break;
                    }
                    continue;
                }
                if matches!(next, ';' | '|' | '&') && !target.is_empty() {
                    break;
                }
                target.push(next);
            }
            if !target.is_empty() {
                targets.push(target);
            }
            token.clear();
            continue;
        }
        if c.is_whitespace() || matches!(c, ';' | '|' | '&') {
            if after_tee && !token.is_empty() && !token.starts_with('-') {
                targets.push(token.clone());
            }
            after_tee = token == "tee" || token.ends_with("/tee");
            token.clear();
            continue;
        }
        token.push(c);
    }
    if after_tee && !token.is_empty() && !token.starts_with('-') {
        targets.push(token);
    }
    targets
}

/// A write outside the workspace root, reported as the offending target.
///
/// Relative targets are resolved against the workspace root, which is the
/// shell's starting directory. A command that `cd`s elsewhere first can move
/// its writes out of view; that case is not detectable without executing the
/// command, so this deliberately errs towards under-reporting.
pub fn shell_writes_outside(command: &str, root: &std::path::Path) -> Option<String> {
    let root = root.canonicalize().unwrap_or_else(|_| lexical_clean(root));
    let scrubbed = command.replace("2>&1", " ").replace("2>&", " ");
    for target in write_targets(&scrubbed) {
        match resolve_shell_path(&target, &root) {
            Some(path) if !path.starts_with(&root) => return Some(target),
            _ => {}
        }
    }
    None
}

/// Tools that can serve as the confirming read.
pub fn is_read_tool(tool: &str) -> bool {
    matches!(
        tool,
        "files"
            | "glob"
            | "grep"
            | "lsp"
            | "skill"
            | "skill_resource"
            | "image_vision"
            | "web_fetch"
            | "web_fetch_pdf"
            | "web_search"
            | "network"
            | "workspace_check"
            | "knowledge"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(value: serde_json::Value) -> serde_json::Value {
        value
    }

    #[test]
    fn a_write_leaves_an_outstanding_gate() {
        let mut ledger = VerificationLedger::default();
        assert!(ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "a.rs"}))));
        assert!(ledger.is_blocked());
        assert_eq!(ledger.outstanding(), vec!["path:a.rs".to_string()]);
    }

    #[test]
    fn a_read_leaves_no_gate() {
        let mut ledger = VerificationLedger::default();
        assert!(!ledger.requires_confirmation("grep", &args(serde_json::json!({"pattern": "x"}))));
        assert!(!ledger.is_blocked());
    }

    #[test]
    fn a_files_read_leaves_no_gate_but_a_write_does() {
        let mut ledger = VerificationLedger::default();
        assert!(!ledger.requires_confirmation(
            "files",
            &args(serde_json::json!({"action": "read", "path": "a.rs"}))
        ));
        assert!(ledger.requires_confirmation(
            "files",
            &args(serde_json::json!({"action": "write", "path": "a.rs"}))
        ));
        assert!(ledger.is_blocked());
    }

    #[test]
    fn a_destructive_shell_command_is_flagged() {
        assert!(shell_destructive_reason("rm -rf build").is_some());
        assert!(shell_destructive_reason("git reset --hard HEAD~5").is_some());
        assert!(shell_destructive_reason("cargo test --workspace > out.log").is_some());
        assert!(shell_destructive_reason("find . -name '*.tmp' -delete").is_some());
    }

    #[test]
    fn a_benign_shell_command_is_not_flagged() {
        assert!(shell_destructive_reason("cargo test --workspace").is_none());
        assert!(shell_destructive_reason("git status").is_none());
        // The old substring list flagged `confirm`, `form`, `perform` as `rm`.
        assert!(shell_destructive_reason("confirm the deployment").is_none());
        assert!(shell_destructive_reason("./perform_checks.sh").is_none());
        // fd duplication is not a file write.
        assert!(shell_destructive_reason("make 2>&1 | tail -n 20").is_none());
    }

    #[test]
    fn a_batch_edit_arms_every_target_not_one_empty_path() {
        let mut ledger = VerificationLedger::default();
        assert!(ledger.requires_confirmation(
            "edit",
            &args(serde_json::json!({
                "edits": [
                    {"path": "src/a.rs", "old_string": "a", "new_string": "b"},
                    {"path": "src/b.rs", "old_string": "c", "new_string": "d"}
                ]
            }))
        ));
        assert_eq!(
            ledger.outstanding(),
            vec!["path:src/a.rs".to_string(), "path:src/b.rs".to_string()]
        );

        // Reading one target leaves the other outstanding; the old keying
        // stored `path:` and neither read could ever clear it.
        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "src/a.rs"})),
        );
        assert_eq!(ledger.outstanding(), vec!["path:src/b.rs".to_string()]);
        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "src/b.rs"})),
        );
        assert!(!ledger.is_blocked());
    }

    #[test]
    fn a_confirming_read_clears_only_its_own_target() {
        let mut ledger = VerificationLedger::default();
        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "a.rs"})));
        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "b.rs"})));
        assert_eq!(ledger.outstanding().len(), 2);

        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "a.rs"})),
        );
        assert_eq!(
            ledger.outstanding(),
            vec!["path:b.rs".to_string()],
            "reading a.rs must not clear the gate for b.rs"
        );

        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "b.rs"})),
        );
        assert!(!ledger.is_blocked());
    }

    #[test]
    fn a_confirming_read_clears_the_gate() {
        let mut ledger = VerificationLedger::default();
        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "a.rs"})));
        assert!(ledger.is_blocked());
        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "a.rs"})),
        );
        assert!(
            !ledger.is_blocked(),
            "the read must actually clear the gate"
        );
    }

    #[test]
    fn a_broad_read_does_not_confirm_an_unrelated_path() {
        let mut ledger = VerificationLedger::default();
        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "a.rs"})));
        assert!(ledger.is_blocked());

        // A grep (or any un-scoped read) used to clear the *whole* outstanding
        // set, so an edit could be "confirmed" by an unrelated search.
        ledger.confirm("grep", &args(serde_json::json!({"pattern": "fn main"})));
        assert_eq!(
            ledger.outstanding(),
            vec!["path:a.rs".to_string()],
            "an unrelated grep must not confirm the edit"
        );

        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "a.rs"})),
        );
        assert!(!ledger.is_blocked(), "reading the target clears it");
    }

    #[test]
    fn path_spellings_are_normalised_before_matching() {
        let mut ledger = VerificationLedger::default().with_root(Some("/workspace"));
        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "./src/../a.rs"})));
        assert_eq!(ledger.outstanding(), vec!["path:a.rs".to_string()]);

        // A different spelling of the same file must close the same gate.
        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "/workspace/a.rs"})),
        );
        assert!(
            !ledger.is_blocked(),
            "an absolute read of the same file must confirm the edit"
        );
    }

    #[test]
    fn a_backslash_rooted_path_shares_the_slash_rooted_key() {
        let mut ledger = VerificationLedger::default().with_root(Some("/workspace"));
        ledger.requires_confirmation(
            "edit",
            &args(serde_json::json!({"path": "\\workspace\\a.rs"})),
        );
        assert_eq!(ledger.outstanding(), vec!["path:a.rs".to_string()]);

        // The same file spelled with forward slashes must clear that gate.
        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "/workspace/a.rs"})),
        );
        assert!(!ledger.is_blocked());
    }

    #[test]
    fn an_unscoped_read_does_not_confirm_a_command_effect() {
        let mut ledger = VerificationLedger::default();
        ledger.requires_confirmation(
            "terminal",
            &args(serde_json::json!({"command": "rm -f old.txt"})),
        );
        assert_eq!(ledger.outstanding(), vec!["cmd:rm -f old.txt".to_string()]);

        // A grep / web fetch used to expand `covered` to every `cmd:` key and
        // clear all outstanding destructive commands at once.
        ledger.confirm("grep", &args(serde_json::json!({"pattern": "old"})));
        assert!(
            ledger.is_blocked(),
            "an unrelated read must not confirm a destructive command"
        );

        // Only re-running the exact command is accepted as its read-back.
        ledger.note_command("rm -f old.txt", true);
        assert!(!ledger.is_blocked());
    }

    #[test]
    fn a_mutation_rearms_a_previously_confirmed_target() {
        let mut ledger = VerificationLedger::default();
        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "a.rs"})));
        ledger.confirm(
            "files",
            &args(serde_json::json!({"action": "read", "path": "a.rs"})),
        );
        assert!(!ledger.is_blocked());

        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "a.rs"})));
        assert!(
            ledger.is_blocked(),
            "a new edit must invalidate the earlier read-back"
        );
    }

    #[test]
    fn a_write_does_not_clear_the_gate() {
        let mut ledger = VerificationLedger::default();
        ledger.requires_confirmation("edit", &args(serde_json::json!({"path": "a.rs"})));
        ledger.confirm("edit", &args(serde_json::json!({"path": "a.rs"})));
        assert!(
            ledger.is_blocked(),
            "another write is not a confirming read"
        );
    }

    #[test]
    fn unknown_tools_are_never_destructive() {
        let mut ledger = VerificationLedger::default();
        assert!(!ledger.requires_confirmation("browser", &args(serde_json::json!({}))));
        assert!(!ledger.is_blocked());
    }

    /// An owned `String` is how the engine records its own auto-verify run; a
    /// borrowed `&str` is how it records a model's terminal call.
    fn engine_run(ledger: &mut VerificationLedger, command: &str) {
        ledger.note_command(&command.to_string(), true);
    }

    #[test]
    fn a_mutation_arms_the_check_gate_and_the_check_clears_it() {
        let mut ledger = VerificationLedger::new(Some("pnpm rust:test".into()));
        ledger.note_mutation("src/lib.rs");
        assert!(ledger.needs_verification());
        assert_eq!(ledger.unverified(), vec!["src/lib.rs".to_string()]);

        engine_run(&mut ledger, "pnpm rust:test");
        assert!(!ledger.needs_verification());
        assert_eq!(ledger.verified_by(), Some(CommandProvenance::Engine));
    }

    #[test]
    fn an_unrelated_or_failing_command_does_not_clear_the_gate() {
        let mut ledger = VerificationLedger::new(Some("pnpm rust:test".into()));
        ledger.note_mutation("src/lib.rs");

        ledger.note_command("ls -la", true);
        assert!(ledger.needs_verification(), "`ls` is not a check");

        ledger.note_command(&"pnpm rust:test".to_string(), false);
        assert!(
            ledger.needs_verification(),
            "a failing check must not clear the gate"
        );
    }

    #[test]
    fn the_gate_is_inert_without_a_configured_command() {
        let mut ledger = VerificationLedger::new(None);
        ledger.note_mutation("src/lib.rs");
        assert!(!ledger.needs_verification());
        assert!(ledger.unverified().is_empty());

        // A blank command is the same as none: there is nothing to run.
        let mut blank = VerificationLedger::new(Some("   ".into()));
        blank.note_mutation("src/lib.rs");
        assert!(!blank.needs_verification());
    }

    #[test]
    fn an_engine_run_with_extra_arguments_is_not_the_configured_check() {
        let mut ledger = VerificationLedger::new(Some("pnpm rust:test".into()));
        ledger.note_mutation("src/lib.rs");
        ledger.note_command(&"cd x && pnpm rust:test -- --nocapture".to_string(), true);
        assert!(
            ledger.needs_verification(),
            "the engine dispatches the configured command verbatim; extra argv is a different command"
        );
    }

    #[test]
    fn only_the_engines_own_check_run_unlocks_the_gate() {
        let mut ledger = VerificationLedger::new(Some("pnpm test".into()));
        ledger.note_mutation("src/lib.rs");

        // Forgery shapes: help/version output and an `echo`-style wrapper.
        ledger.note_command("echo pnpm test", true);
        ledger.note_command("pnpm test --help", true);
        ledger.note_command("pnpm test --version", true);
        // Even the exact command typed by the model is not the engine's run.
        ledger.note_command("pnpm test", true);
        assert!(
            ledger.needs_verification(),
            "no model-issued command may satisfy the check gate"
        );
        assert_eq!(ledger.verified_by(), None);

        engine_run(&mut ledger, "pnpm test");
        assert!(!ledger.needs_verification());
        assert_eq!(ledger.verified_by(), Some(CommandProvenance::Engine));
    }

    #[test]
    fn a_different_script_with_the_configured_prefix_does_not_satisfy_it() {
        let mut ledger = VerificationLedger::new(Some("pnpm test".into()));
        ledger.note_mutation("src/lib.rs");
        ledger.note_command("pnpm test:unit", true);
        assert!(
            ledger.needs_verification(),
            "`pnpm test:unit` is not the configured `pnpm test`"
        );
    }

    #[test]
    fn a_model_command_with_the_configured_suffix_does_not_unlock() {
        let mut ledger = VerificationLedger::new(Some("test".into()));
        ledger.note_mutation("src/lib.rs");
        // `latest` ends in `test`, but it is a different command.
        ledger.note_command("cargo latest", true);
        assert!(
            ledger.needs_verification(),
            "`latest` must not satisfy a configured `test`"
        );
        engine_run(&mut ledger, "test");
        assert!(!ledger.needs_verification());
    }

    #[test]
    fn an_edit_batch_arms_every_path_it_touches() {
        let paths = mutated_paths(
            "edit",
            &serde_json::json!({
                "edits": [
                    {"path": "a.rs", "old_string": "x", "new_string": "y"},
                    {"path": "b.rs", "old_string": "x", "new_string": "y"}
                ]
            }),
        );
        assert_eq!(paths, vec!["a.rs", "b.rs"]);
    }

    #[test]
    fn a_file_read_does_not_arm_the_gate_but_a_write_does() {
        assert!(mutated_paths(
            "files",
            &serde_json::json!({"action": "read", "path": "a.rs"})
        )
        .is_empty());
        assert_eq!(
            mutated_paths(
                "files",
                &serde_json::json!({"action": "write", "path": "a.rs"})
            ),
            vec!["a.rs"]
        );
    }

    #[test]
    fn a_write_inside_the_workspace_is_allowed() {
        let root = std::path::Path::new("/tmp/mixd-escape-in");
        assert!(shell_writes_outside("cargo test > out.log", root).is_none());
        assert!(shell_writes_outside("printf x > src/generated.rs", root).is_none());
    }

    #[test]
    fn a_write_outside_the_workspace_is_reported() {
        let root = std::path::Path::new("/tmp/mixd-escape-out");
        assert_eq!(
            shell_writes_outside("echo pwned > /etc/hosts", root),
            Some("/etc/hosts".to_string())
        );
        assert_eq!(
            shell_writes_outside("echo pwned > ../../outside.txt", root),
            Some("../../outside.txt".to_string())
        );
        assert_eq!(
            shell_writes_outside("echo x | tee /tmp/elsewhere.log", root),
            Some("/tmp/elsewhere.log".to_string())
        );
    }

    #[test]
    fn descriptor_redirection_is_not_a_file_write() {
        let root = std::path::Path::new("/tmp/mixd-escape-fd");
        assert!(shell_writes_outside("make 2>&1 | tail -n 20", root).is_none());
        assert!(shell_writes_outside("cargo test > /dev/null", root).is_none());
    }

    #[test]
    fn an_escalation_wrapper_is_reported() {
        assert_eq!(
            shell_escalation("sudo rm -rf build"),
            Some("sudo".to_string())
        );
        assert!(shell_escalation("cargo build").is_none());
    }

    #[test]
    fn git_wipe_commands_are_flagged() {
        assert!(destructive_reason(
            "terminal",
            &serde_json::json!({"command": "git reset --hard HEAD~5"})
        )
        .is_some());
        assert!(
            destructive_reason("terminal", &serde_json::json!({"command": "git status"})).is_none()
        );
    }

    #[test]
    fn destructive_variants_are_matched_on_command_names() {
        for command in [
            "rm -r src",
            "git restore --staged .",
            "git --no-pager reset --hard HEAD~1",
            "sed -i 's/a/b/' src/file.rs",
            "perl -i -pe 's/a/b/' src/file.rs",
            "python3 -c 'import os; os.remove(\"/tmp/x\")'",
            "python -c 'import shutil; shutil.rmtree(\"/tmp/x\")'",
            "find . -name '*.tmp' -exec rm {} +",
            "unlink old.txt",
        ] {
            assert!(
                shell_destructive_reason(command).is_some(),
                "{command} must be destructive"
            );
        }
        for command in [
            "echo rm -rf /",
            "echo git restore .",
            "echo pnpm test",
            "git status",
            "cargo test",
        ] {
            assert!(
                shell_destructive_reason(command).is_none(),
                "{command} must not be destructive"
            );
        }
    }

    #[test]
    fn send_input_is_treated_as_the_command() {
        assert!(destructive_reason(
            "terminal",
            &serde_json::json!({"action": "send", "input": "rm -rf build"})
        )
        .is_some());
        assert!(destructive_reason(
            "terminal",
            &serde_json::json!({"action": "send", "input": "echo ok"})
        )
        .is_none());
    }
}

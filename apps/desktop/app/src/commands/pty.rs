//! Interactive terminal sessions for the xterm.js pane.
//!
//! One raw PTY per UI tab, owned by this process and addressed by a
//! caller-supplied session id. Output is kept in a bounded byte ring and read
//! incrementally by byte offset, so polling a quiet terminal is cheap and a
//! burst of build output never blocks the WebView. Bytes travel as base64 to
//! preserve multi-byte UTF-8 sequences that straddle two reads.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::State;

use crate::AppState;

/// Tail of the scrollback kept per session. 256 KiB of raw terminal bytes is
/// several screens of ordinary output and still bounded across 32 tabs.
const RING_CAPACITY: usize = 256 * 1024;
/// Maximum bytes returned by one `pty_read` call (base64 over IPC).
const READ_CHUNK: usize = 64 * 1024;
const MAX_SESSIONS: usize = 32;
/// A keystroke write to a PTY can block if the slave side stops draining
/// input; bound it so one wedged shell cannot park a blocking-pool thread
/// forever (or at least lets the caller surface a timeout instead of hanging).
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

struct Ring {
    data: VecDeque<u8>,
    /// Absolute stream offset of `data[0]`.
    base: u64,
    closed: bool,
}

impl Ring {
    fn new() -> Self {
        Self {
            data: VecDeque::new(),
            base: 0,
            closed: false,
        }
    }

    fn append(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        if chunk.len() >= RING_CAPACITY {
            // A single chunk larger than the window evicts everything older
            // than its own tail; skip the intermediate extend/drain.
            let old_end = self.end();
            let keep = &chunk[chunk.len() - RING_CAPACITY..];
            self.data.clear();
            self.data.extend(keep.iter().copied());
            self.base = old_end + (chunk.len() - RING_CAPACITY) as u64;
            return;
        }
        self.data.extend(chunk.iter().copied());
        if self.data.len() > RING_CAPACITY {
            let overflow = self.data.len() - RING_CAPACITY;
            // VecDeque::drain from the front is O(overflow), not O(len), so a
            // busy shell no longer shifts the whole 256 KiB scrollback on
            // every 8 KiB read chunk.
            self.data.drain(..overflow);
            self.base += overflow as u64;
        }
    }

    fn end(&self) -> u64 {
        self.base + self.data.len() as u64
    }

    /// Bytes from `offset` (clamped to the retained window), capped to
    /// [`READ_CHUNK`]. Returns `(bytes, next_offset, dropped_bytes, has_more)`.
    /// `dropped_bytes` is non-zero when the reader fell behind and the ring
    /// evicted data it had not consumed yet.
    fn read_from(&self, offset: u64) -> (Vec<u8>, u64, u64, bool) {
        let dropped = self.base.saturating_sub(offset);
        let start = offset.max(self.base);
        if start >= self.end() {
            return (Vec::new(), self.end(), dropped, false);
        }
        let local = (start - self.base) as usize;
        let end = (local + READ_CHUNK).min(self.data.len());
        let next = self.base + end as u64;
        let bytes = self
            .data
            .iter()
            .skip(local)
            .take(end - local)
            .copied()
            .collect();
        (bytes, next, dropped, next < self.end())
    }
}

struct PtySession {
    /// The PTY master writer is blocking. Keeping it behind a std mutex lets
    /// `pty_write` move the whole write+flush to `spawn_blocking` without
    /// holding a Tokio guard across an await; poison is recovered because a
    /// panicked writer task must not brick the tab.
    writer: Arc<StdMutex<Box<dyn Write + Send>>>,
    master: StdMutex<Option<Box<dyn MasterPty + Send>>>,
    ring: Arc<StdMutex<Ring>>,
    alive: Arc<AtomicBool>,
    /// Set once `child.wait()` has reaped the shell. After that its pid may be
    /// reused, so raw process-group signals must not be delivered to it.
    exited: Arc<AtomicBool>,
    killer: StdMutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    root: String,
    /// On Unix the shell is started with `setsid()`, so its pid is also its
    /// session and process-group leader. `kill_session` signals the whole
    /// group, not just the shell process.
    #[cfg(unix)]
    pid: Option<i32>,
}

fn sessions() -> &'static StdMutex<HashMap<String, Arc<PtySession>>> {
    static SESSIONS: OnceLock<StdMutex<HashMap<String, Arc<PtySession>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| StdMutex::new(HashMap::new()))
}

/// Serialises `pty_open` from the capacity/duplicate check through spawn and
/// insert. All map access is still short and synchronous, but two concurrent
/// opens of the same tab can no longer both decide to create and overwrite
/// (and leak) each other's shell.
fn open_lock() -> &'static tokio::sync::Mutex<()> {
    static OPEN_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    OPEN_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
}

fn canonical_or_owned(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn require_granted(state: &AppState, root: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(root);
    if !state.grants.is_granted(&path) {
        return Err("workspace is not granted; open the folder first".to_string());
    }
    // Store/compare one canonical spelling so `/var/...` and `/private/var/...`
    // (or a symlinked project root) reattach to the same tab and match
    // `close_sessions_for_root`. Keep the original path if it cannot resolve.
    Ok(canonical_or_owned(&path))
}

fn session(id: &str) -> Result<Arc<PtySession>, String> {
    sessions()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(id)
        .cloned()
        .ok_or_else(|| "terminal session not found".to_string())
}

#[derive(Serialize)]
pub struct PtyReadView {
    /// Base64-encoded raw bytes.
    pub data: String,
    pub next_offset: u64,
    pub alive: bool,
    /// Bytes evicted from the ring before this read could consume them.
    pub dropped: u64,
    /// More bytes are already buffered; read again without waiting.
    pub has_more: bool,
}

fn kill_session(session: &PtySession) {
    // Never signal a reaped pid: the OS may have reused it for an unrelated
    // process by the time a dead tab is closed or its project is removed.
    if session.exited.load(Ordering::SeqCst) {
        session.alive.store(false, Ordering::SeqCst);
        return;
    }
    #[cfg(unix)]
    if let Some(pid) = session.pid.filter(|pid| *pid > 0) {
        // portable-pty starts the shell with `setsid()`, making its pid the
        // session/process-group leader. `killer.kill()` only signals the shell
        // pid, so a child in the same group (a build, a REPL) would survive.
        // Give the group a brief SIGHUP/SIGTERM grace to flush/clean up, then
        // force SIGKILL if anything is still alive.
        let pgid = pid as libc::pid_t;
        unsafe {
            libc::kill(-pgid, libc::SIGHUP);
            libc::kill(-pgid, libc::SIGTERM);
        }
        for _ in 0..10 {
            if session.exited.load(Ordering::SeqCst) {
                break;
            }
            let group_alive = unsafe { libc::kill(-pgid, 0) == 0 };
            if !group_alive {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        if !session.exited.load(Ordering::SeqCst) {
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
                libc::kill(pgid, libc::SIGKILL);
            }
        }
    }
    if !session.exited.load(Ordering::SeqCst) {
        let mut killer = session
            .killer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = killer.kill();
    }
    session.alive.store(false, Ordering::SeqCst);
}

fn resize_master(
    master: &StdMutex<Option<Box<dyn MasterPty + Send>>>,
    size: PtySize,
) -> Result<(), String> {
    let master = master.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(master) = master.as_ref() {
        master
            .resize(size)
            .map_err(|err| format!("could not resize the terminal: {err}"))?;
    }
    Ok(())
}

fn pty_size(cols: Option<u16>, rows: Option<u16>) -> PtySize {
    PtySize {
        rows: rows.unwrap_or(30).clamp(2, 300),
        cols: cols.unwrap_or(100).clamp(2, 500),
        pixel_width: 0,
        pixel_height: 0,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum OpenPlan {
    Reattach,
    ReplaceStale,
    Create,
}

/// Pure decision table for `pty_open`, split out so capacity/duplicate logic
/// can be unit-tested without spawning a shell.
fn classify_open(
    existing_root: Option<&str>,
    root_key: &str,
    session_count: usize,
) -> Result<OpenPlan, String> {
    const LIMIT_ERROR: &str = "ターミナルの同時セッション数が上限に達しました";
    match existing_root {
        Some(root) if root == root_key => Ok(OpenPlan::Reattach),
        Some(_) => {
            // Replacing the stale tab removes one entry before the insert, so
            // the count stays the same and is not blocked by the cap.
            if session_count > MAX_SESSIONS {
                Err(LIMIT_ERROR.to_string())
            } else {
                Ok(OpenPlan::ReplaceStale)
            }
        }
        None => {
            if session_count >= MAX_SESSIONS {
                Err(LIMIT_ERROR.to_string())
            } else {
                Ok(OpenPlan::Create)
            }
        }
    }
}

/// Kills a just-spawned child when setup fails before the waiter thread takes
/// ownership (e.g. `try_clone_reader` / `take_writer` returns an error).
struct ChildGuard(Option<Box<dyn portable_pty::Child + Send + Sync>>);

impl ChildGuard {
    fn new(child: Box<dyn portable_pty::Child + Send + Sync>) -> Self {
        Self(Some(child))
    }

    fn take(&mut self) -> Option<Box<dyn portable_pty::Child + Send + Sync>> {
        self.0.take()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
        }
    }
}

/// Spawn (or reattach to) a raw login shell session for one terminal tab.
#[tauri::command]
pub async fn pty_open(
    state: State<'_, AppState>,
    root: String,
    session_id: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<(), String> {
    if !valid_session_id(&session_id) {
        return Err("invalid terminal session id".to_string());
    }
    let root = require_granted(&state, &root)?;
    let root_key = root.to_string_lossy().to_string();
    // Serialise check + spawn + insert. `read_settings` below yields, so this
    // must be an async mutex; no std map guard is held across any await.
    let _open_guard = open_lock().lock().await;

    let (existing, plan) = {
        let map = sessions().lock().unwrap_or_else(|p| p.into_inner());
        let existing = map.get(&session_id).cloned();
        let plan = classify_open(
            existing.as_ref().map(|s| s.root.as_str()),
            &root_key,
            map.len(),
        )?;
        (existing, plan)
    };
    match plan {
        OpenPlan::Reattach => {
            let existing = existing.ok_or_else(|| "terminal session not found".to_string())?;
            // A tab id is stable across project switches and window resizes.
            // On reattach apply the size the caller now has so the shell does
            // not stay stuck at the dimension of the previous mount.
            if cols.is_some() || rows.is_some() {
                resize_master(&existing.master, pty_size(cols, rows))?;
            }
            return Ok(());
        }
        OpenPlan::ReplaceStale => {
            let stale = sessions()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&session_id);
            if let Some(old) = stale {
                kill_session(&old);
            }
        }
        OpenPlan::Create => {}
    }

    let settings = crate::commands::settings::read_settings(state.storage.pool())
        .await
        .map_err(|err| format!("ターミナルの設定を読み込めないため起動できません: {err}"))?;
    let sandbox = mixd_tools::terminal::effective_sandbox_enabled(settings.sandbox_terminal);
    let config = mixd_tools::terminal::pane_shell_config(
        &root,
        sandbox,
        sandbox && settings.sandbox_terminal_network,
        sandbox && settings.sandbox_terminal_strict,
    )
    .ok_or_else(|| "ターミナルのサンドボックスを構築できないため起動できません".to_string())?;

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(pty_size(cols, rows))
        .map_err(|err| format!("could not open a pty: {err}"))?;

    let mut cmd = CommandBuilder::new(&config.program);
    for arg in &config.args {
        cmd.arg(arg);
    }
    cmd.cwd(&root);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env(
        "LANG",
        std::env::var("LANG").unwrap_or_else(|_| "en_US.UTF-8".into()),
    );

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|err| format!("could not start the shell: {err}"))?;
    drop(pair.slave);

    let killer = child.clone_killer();
    #[cfg(unix)]
    let pid = child.process_id().and_then(|pid| i32::try_from(pid).ok());
    let mut child_guard = ChildGuard::new(child);
    // Any early return while the guard is armed kills the child, so a failed
    // reader/writer setup cannot leak a shell with no session handle.
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|err| format!("could not read the pty: {err}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|err| format!("could not write to the pty: {err}"))?;
    let mut child = child_guard
        .take()
        .ok_or_else(|| "could not start the shell".to_string())?;

    let ring = Arc::new(StdMutex::new(Ring::new()));
    let alive = Arc::new(AtomicBool::new(true));
    let exited = Arc::new(AtomicBool::new(false));

    {
        let ring = ring.clone();
        let alive = alive.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = ring.lock() {
                            guard.append(&buf[..n]);
                        }
                    }
                    Err(_) => break,
                }
            }
            if let Ok(mut guard) = ring.lock() {
                guard.closed = true;
            }
            alive.store(false, Ordering::SeqCst);
        });
    }
    {
        let alive = alive.clone();
        let exited = exited.clone();
        std::thread::spawn(move || {
            let _ = child.wait();
            exited.store(true, Ordering::SeqCst);
            alive.store(false, Ordering::SeqCst);
        });
    }

    let session = Arc::new(PtySession {
        writer: Arc::new(StdMutex::new(writer)),
        master: StdMutex::new(Some(pair.master)),
        ring,
        alive,
        exited,
        killer: StdMutex::new(killer),
        root: root_key,
        #[cfg(unix)]
        pid,
    });
    let replaced = sessions()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(session_id, session);
    if let Some(old) = replaced {
        kill_session(&old);
    }
    Ok(())
}

/// Read bytes produced since `offset` (omit to start at the oldest retained
/// byte).
#[tauri::command]
pub async fn pty_read(session_id: String, offset: Option<u64>) -> Result<PtyReadView, String> {
    let session = session(&session_id)?;
    let (bytes, next, dropped, has_more) = {
        let ring = session.ring.lock().unwrap_or_else(|p| p.into_inner());
        let start = offset.unwrap_or(ring.base);
        ring.read_from(start)
    };
    Ok(PtyReadView {
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
        next_offset: next,
        alive: session.alive.load(Ordering::SeqCst),
        dropped,
        has_more,
    })
}

/// Send keystrokes (already UTF-8 text from xterm.js) to the shell.
#[tauri::command]
pub async fn pty_write(session_id: String, data: String) -> Result<(), String> {
    let session = session(&session_id)?;
    if data.is_empty() {
        return Ok(());
    }
    if data.len() > 1024 * 1024 {
        return Err("terminal input is too large".to_string());
    }
    let writer = session.writer.clone();
    let bytes = data.into_bytes();
    let task = tokio::task::spawn_blocking(move || {
        let mut writer = writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        writer.write_all(&bytes).and_then(|_| writer.flush())
    });
    match tokio::time::timeout(WRITE_TIMEOUT, task).await {
        Err(_) => {
            // The blocking write cannot be cancelled; its session must not be
            // reused. Drop it from the map and close its shell so the blocked
            // writer unblocks and the next open starts a fresh session.
            let removed = {
                let mut map = sessions().lock().unwrap_or_else(|p| p.into_inner());
                if map
                    .get(&session_id)
                    .is_some_and(|current| Arc::ptr_eq(current, &session))
                {
                    map.remove(&session_id)
                } else {
                    None
                }
            };
            if let Some(removed) = removed {
                kill_session(&removed);
            }
            Err("timed out writing to the terminal".to_string())
        }
        Ok(Err(err)) => Err(format!("terminal write task failed: {err}")),
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(Ok(Err(err))) => Err(format!("could not write to the terminal: {err}")),
    }
}

#[tauri::command]
pub async fn pty_resize(session_id: String, cols: u16, rows: u16) -> Result<(), String> {
    let session = session(&session_id)?;
    resize_master(&session.master, pty_size(Some(cols), Some(rows)))
}

#[tauri::command]
pub async fn pty_close(session_id: String) -> Result<(), String> {
    let removed = sessions()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&session_id);
    if let Some(session) = removed {
        kill_session(&session);
        tracing::debug!(root = %session.root, "closed a terminal pty session");
    }
    Ok(())
}

/// Close every interactive session whose workspace matches `root` (used when
/// a project is removed).
pub fn close_sessions_for_root(root: &Path) {
    let canonical = canonical_or_owned(root);
    let removed: Vec<Arc<PtySession>> = {
        let mut map = sessions().lock().unwrap_or_else(|p| p.into_inner());
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, s)| canonical_or_owned(Path::new(&s.root)) == canonical)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter().filter_map(|id| map.remove(&id)).collect()
    };
    for session in removed {
        kill_session(&session);
    }
}

/// Close every interactive session (app shutdown).
pub fn close_all_sessions() {
    let removed: Vec<Arc<PtySession>> = {
        let mut map = sessions().lock().unwrap_or_else(|p| p.into_inner());
        map.drain().map(|(_, session)| session).collect()
    };
    for session in removed {
        kill_session(&session);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_trims_and_tracks_absolute_offsets() {
        let mut ring = Ring::new();
        ring.append(b"hello");
        let (bytes, next, dropped, has_more) = ring.read_from(0);
        assert_eq!(bytes, b"hello");
        assert_eq!(next, 5);
        assert_eq!(dropped, 0);
        assert!(!has_more);
        assert_eq!(ring.read_from(5).0, Vec::<u8>::new());
    }

    #[test]
    fn ring_drops_old_bytes_but_advances_base() {
        let mut ring = Ring::new();
        let big = vec![b'x'; RING_CAPACITY + 10];
        ring.append(&big);
        assert_eq!(ring.base, 10);
        assert_eq!(ring.data.len(), RING_CAPACITY);
        let (bytes, next, dropped, has_more) = ring.read_from(0);
        assert!(bytes.len() <= READ_CHUNK);
        assert_eq!(bytes.len(), READ_CHUNK);
        assert_eq!(dropped, 10);
        assert!(has_more);
        assert_eq!(ring.read_from(0).0.len(), READ_CHUNK);
        assert!(next >= READ_CHUNK as u64);
    }

    #[test]
    fn ring_reads_across_a_wrapped_vecdeque() {
        let mut ring = Ring::new();
        // Fill to within 10 bytes of capacity, then push enough to wrap the
        // VecDeque's backing buffer and evict the first 90 bytes.
        ring.append(&vec![b'a'; RING_CAPACITY - 10]);
        let tail = vec![b'b'; 100];
        ring.append(&tail);
        assert_eq!(ring.base, 90);
        assert_eq!(ring.data.len(), RING_CAPACITY);
        assert_eq!(ring.end(), 90 + RING_CAPACITY as u64);

        // Reading from the end of the retained window crosses the wrapped
        // VecDeque boundary and returns the exact suffix.
        let start = ring.end() - 110;
        let (bytes, next, dropped, has_more) = ring.read_from(start);
        assert_eq!(dropped, 0);
        assert_eq!(bytes.len(), 110);
        assert!(bytes[..10].iter().all(|b| *b == b'a'));
        assert!(bytes[10..].iter().all(|b| *b == b'b'));
        assert_eq!(next, ring.end());
        assert!(!has_more);

        // A reader behind the retained window reports the evicted prefix.
        let (bytes, next, dropped, has_more) = ring.read_from(0);
        assert_eq!(dropped, 90, "reader started before the retained window");
        assert_eq!(bytes.len(), READ_CHUNK);
        assert_eq!(next, ring.base + READ_CHUNK as u64);
        assert!(has_more, "the remaining scrollback is still buffered");
    }

    #[test]
    fn session_ids_reject_path_like_values() {
        assert!(valid_session_id("terminal:tab-1"));
        assert!(!valid_session_id("../escape"));
        assert!(!valid_session_id(""));
        assert!(!valid_session_id(&"a".repeat(81)));
    }

    #[test]
    fn open_plan_reattaches_replaces_and_enforces_capacity() {
        assert_eq!(
            classify_open(Some("/a"), "/a", MAX_SESSIONS).unwrap(),
            OpenPlan::Reattach,
            "an existing same-root tab reattaches even at capacity"
        );
        assert_eq!(
            classify_open(Some("/a"), "/b", MAX_SESSIONS).unwrap(),
            OpenPlan::ReplaceStale,
            "switching a tab to another root frees its own slot"
        );
        assert_eq!(
            classify_open(None, "/a", MAX_SESSIONS - 1).unwrap(),
            OpenPlan::Create
        );
        assert!(
            classify_open(None, "/a", MAX_SESSIONS).is_err(),
            "a brand-new tab must not exceed the session cap"
        );
    }
}

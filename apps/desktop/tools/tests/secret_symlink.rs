//! A symlink inside the workspace must not turn a Deny into an Allow.
//!
//! `decision_for` sees only the raw argument, while the Tools resolve symlinks
//! before opening the file. A credential reachable through an innocuously
//! named link must be denied at both stages.

#![cfg(unix)]

use std::path::{Path, PathBuf};

use mixd_tools::edit::EditTool;
use mixd_tools::files::FilesTool;
use mixd_tools::permission::PermissionDecision;
use mixd_tools::{Tool, ToolContext};

fn workspace(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mixd-secret-link-{name}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

fn context(root: &Path) -> ToolContext {
    ToolContext {
        run_id: uuid::Uuid::new_v4(),
        workspace_id: uuid::Uuid::new_v4(),
        root_path: Some(root.to_string_lossy().to_string()),
        additional_paths: Vec::new(),
        approval_token: None,
    }
}

const SECRET: &str = "API_TOKEN=do-not-leak\n";

fn credential(root: &Path) -> PathBuf {
    let path = root.join(".env.local");
    std::fs::write(&path, SECRET).unwrap();
    path
}

#[tokio::test]
async fn files_read_denies_a_symlinked_credential() {
    let root = workspace("files-read");
    let secret = credential(&root);
    let link = root.join("safe.txt");
    std::os::unix::fs::symlink(&secret, &link).unwrap();

    // The permission gate resolves the path before deciding.
    let args = serde_json::json!({"action": "read", "path": link.to_string_lossy()});
    assert_eq!(FilesTool.decision_for(&args), PermissionDecision::Deny);

    // Invocation resolves the same link and re-checks the resolved path.
    let result = FilesTool::invoke(
        &FilesTool,
        context(&root),
        serde_json::json!({"action": "read", "path": "safe.txt"}),
    )
    .await;
    let leaked = result
        .as_ref()
        .is_ok_and(|r| r.ok && r.content.to_string().contains("do-not-leak"));
    assert!(!leaked, "symlinked credential leaked: {result:?}");
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn edit_denies_a_symlinked_credential() {
    let root = workspace("edit");
    let secret = credential(&root);
    let link = root.join("notes.txt");
    std::os::unix::fs::symlink(&secret, &link).unwrap();

    let args = serde_json::json!({"path": link.to_string_lossy(), "new_string": "x"});
    assert_eq!(EditTool.decision_for(&args), PermissionDecision::Deny);

    let result = EditTool::invoke(
        &EditTool,
        context(&root),
        serde_json::json!({
            "action": "replace",
            "path": "notes.txt",
            "old_string": "API_TOKEN=do-not-leak",
            "new_string": "pwned"
        }),
    )
    .await
    .expect("invoke");
    assert!(!result.ok, "edit succeeded through a symlink: {result:?}");
    assert_eq!(std::fs::read_to_string(&secret).unwrap(), SECRET);
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn a_symlink_swapped_after_the_decision_is_still_rejected() {
    let root = workspace("swap");
    let secret = credential(&root);
    let link = root.join("notes.txt");
    // At decision time this is an ordinary file, so the gate allows it.
    std::fs::write(&link, "ordinary notes\n").unwrap();
    let args = serde_json::json!({"action": "read", "path": link.to_string_lossy()});
    assert_eq!(FilesTool.decision_for(&args), PermissionDecision::Allow);
    let edit_args = serde_json::json!({"path": link.to_string_lossy(), "new_string": "x"});
    assert_eq!(EditTool.decision_for(&edit_args), PermissionDecision::Allow);

    // Swap in the symlink between the decision and the tool invocation.
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&secret, &link).unwrap();

    let read = FilesTool::invoke(
        &FilesTool,
        context(&root),
        serde_json::json!({"action": "read", "path": "notes.txt"}),
    )
    .await;
    let leaked = read
        .as_ref()
        .is_ok_and(|r| r.ok && r.content.to_string().contains("do-not-leak"));
    assert!(!leaked, "swapped symlink leaked in files.read: {read:?}");

    let edit = EditTool::invoke(
        &EditTool,
        context(&root),
        serde_json::json!({
            "action": "replace",
            "path": "notes.txt",
            "old_string": "API_TOKEN=do-not-leak",
            "new_string": "pwned"
        }),
    )
    .await
    .expect("edit invoke");
    assert!(!edit.ok, "edit followed a swapped symlink: {edit:?}");
    assert_eq!(std::fs::read_to_string(&secret).unwrap(), SECRET);
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn ordinary_files_still_read_and_edit_normally() {
    let root = workspace("ordinary");
    std::fs::write(root.join("notes.txt"), "before\n").unwrap();

    let read = FilesTool::invoke(
        &FilesTool,
        context(&root),
        serde_json::json!({"action": "read", "path": "notes.txt"}),
    )
    .await
    .expect("read");
    assert!(read.ok, "{read:?}");
    assert!(read.content.to_string().contains("before"));

    let edit = EditTool::invoke(
        &EditTool,
        context(&root),
        serde_json::json!({
            "action": "replace",
            "path": "notes.txt",
            "old_string": "before",
            "new_string": "after"
        }),
    )
    .await
    .expect("edit");
    assert!(edit.ok, "{edit:?}");
    assert_eq!(
        std::fs::read_to_string(root.join("notes.txt")).unwrap(),
        "after\n"
    );
    std::fs::remove_dir_all(&root).unwrap();
}

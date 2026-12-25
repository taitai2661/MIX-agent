//! Cross-crate security invariants that each crate can only assert half of.

use mix_agent_desktop::commands::settings::{sandbox_status, SettingsView};

#[test]
fn approval_wait_ceiling_matches_the_longest_run_budget() {
    // mixd-tools cannot depend on mixd-core, so the two constants must be
    // checked from a crate that can see both.
    assert_eq!(
        mixd_tools::execute::MAX_RUN_WALL_CLOCK_SECS,
        i64::from(mixd_core::mode::MAX_WALL_CLOCK_MINUTES) * 60,
        "an approval may never outlive the longest Run budget"
    );
}

#[test]
fn settings_and_terminal_agree_on_the_sandbox_default() {
    assert_eq!(
        SettingsView::default().sandbox_terminal,
        mixd_tools::terminal::sandbox_default_enabled()
    );
    // Windows deliberately stays off: a Job Object is not filesystem
    // confinement, and `sandbox_status` must say so explicitly. Everywhere
    // else the default tracks OS write-confinement availability.
    if !cfg!(windows) {
        assert_eq!(
            SettingsView::default().sandbox_terminal,
            mixd_tools::terminal::os_sandbox_available()
        );
    }
    let status = sandbox_status();
    if cfg!(windows) {
        assert!(!SettingsView::default().sandbox_terminal);
        assert!(
            status
                .warning
                .as_deref()
                .is_some_and(|w| w.contains("Job Object") || w.contains("ファイル")),
            "the Windows settings pane must warn that file writes are not confined"
        );
    }
}

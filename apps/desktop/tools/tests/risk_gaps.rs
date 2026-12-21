//! Regression tests for dangerous-command forms that used to slip through the
//! approval gate, and for benign lookalikes that must stay allowed.

use mixd_tools::risk::{assess_tool_call, classify_command, RiskLevel};

fn level(command: &str) -> RiskLevel {
    classify_command(command).level
}

#[test]
fn recursive_delete_without_force_is_dangerous() {
    for command in [
        "rm -r src",
        "rm -R src",
        "rm --recursive src",
        "rmdir -r src",
        "env rm -rf src",
        "sudo rm -r src",
    ] {
        assert_eq!(level(command), RiskLevel::Dangerous, "{command}");
    }
    // Routine build-directory cleanup stays merely elevated.
    assert_eq!(level("rm -r node_modules"), RiskLevel::Elevated);
}

#[test]
fn destructive_git_forms_are_dangerous_even_behind_global_flags() {
    for command in [
        "git restore .",
        "git restore --staged src/main.rs",
        "git --no-pager reset",
        "git --no-pager reset --hard HEAD~1",
        "git --no-pager clean -fd",
        "git --no-pager checkout -- .",
        "git push --force origin main",
    ] {
        assert_eq!(level(command), RiskLevel::Dangerous, "{command}");
    }
}

#[test]
fn in_place_edits_are_dangerous() {
    for command in [
        "sed -i 's/a/b/' file.txt",
        "sed -i.bak 's/a/b/' file.txt",
        "perl -i -pe 's/a/b/' file.txt",
        "perl -pi -e 's/a/b/' file.txt",
    ] {
        assert_eq!(level(command), RiskLevel::Dangerous, "{command}");
    }
}

#[test]
fn scripted_deletes_are_dangerous() {
    for command in [
        "python -c \"import os; os.remove('secret.txt')\"",
        "python3 -c \"import os; os.unlink('secret.txt')\"",
        "python -c \"import shutil; shutil.rmtree('/tmp/x')\"",
        "python -c \"from pathlib import Path; Path('x').unlink()\"",
        "unlink secret.txt",
    ] {
        assert_eq!(level(command), RiskLevel::Dangerous, "{command}");
    }
}

#[test]
fn wrapper_programs_are_graded_by_what_they_run() {
    for command in [
        "sh -c 'rm -rf /'",
        "bash -c \"rm -rf ~\"",
        "bash -lc 'rm -rf src'",
        "python3 -c \"import os; os.system('rm -rf /')\"",
        "node -e \"require('child_process').execSync('rm -rf /')\"",
    ] {
        assert_eq!(level(command), RiskLevel::Dangerous, "{command}");
    }
    for command in [
        "sh -c 'cargo test'",
        "bash -c 'echo rm -rf /'",
        "python3 -c 'print(1)'",
        "node -e 'console.log(1)'",
    ] {
        assert_eq!(level(command), RiskLevel::Safe, "{command}");
    }
}

#[test]
fn find_exec_rm_is_dangerous() {
    for command in [
        "find . -name '*.tmp' -exec rm {} +",
        "find /tmp -exec rm -f {} \\;",
        "find . -delete",
    ] {
        assert_eq!(level(command), RiskLevel::Dangerous, "{command}");
    }
}

#[test]
fn text_that_merely_mentions_dangerous_commands_is_not_dangerous() {
    for command in [
        "echo rm -rf /",
        "echo rm -r src",
        "echo git restore .",
        "echo git --no-pager reset",
        "echo sed -i 's/a/b/' file.txt",
        "echo perl -i -pe 's/a/b/' file.txt",
        "echo python -c \"os.remove('x')\"",
        "echo find . -exec rm {} +",
        "echo unlink secret.txt",
        "git status",
        "git diff HEAD~1",
        "cargo test",
    ] {
        assert_eq!(level(command), RiskLevel::Safe, "{command}");
    }
}

#[test]
fn terminal_send_input_uses_the_same_token_classifier() {
    let assessment = assess_tool_call(
        "terminal",
        &serde_json::json!({"action": "send", "input": "git --no-pager reset --hard\n"}),
    );
    assert_eq!(assessment.level, RiskLevel::Dangerous);
    let benign = assess_tool_call(
        "terminal",
        &serde_json::json!({"action": "send", "input": "echo rm -rf /\n"}),
    );
    assert_eq!(benign.level, RiskLevel::Safe);
}

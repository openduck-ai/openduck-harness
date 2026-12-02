use anyhow::Result;
use async_trait::async_trait;
use openduck_harness::eval::task::TaskSpec;
use openduck_harness::policy::{AgentAction, AgentPolicy, HarnessContextView};
use openduck_harness::runtime::AgentHarness;
use openduck_harness::sandbox::worktree::{UntrackedFileMode, WorktreeConfig, WorktreeSandbox};
use openduck_harness::sandbox::SandboxDriver;
use openduck_harness::types::{ExecOptions, RunStatus, ToolCallRequest, ToolDefinition};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::tempdir;

fn run_git(cwd: &Path, args: &[&str]) {
    let output = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("git");
    assert!(
        output.status.success(),
        "git {} failed: {}",
        args.join(" "),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn init_git_repo(dir: &Path) {
    run_git(dir, &["-c", "init.defaultBranch=main", "init"]);
    run_git(dir, &["config", "user.name", "Tester"]);
    run_git(dir, &["config", "user.email", "tester@example.com"]);
}

#[tokio::test]
async fn kept_temporary_worktree_preserves_uncommitted_files_after_cleanup_and_drop() {
    let repo = tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("README.md"), "original").unwrap();
    run_git(repo.path(), &["add", "README.md"]);
    run_git(repo.path(), &["commit", "-m", "initial"]);
    let mut config = WorktreeConfig::new(repo.path())
        .with_branch("preserved-task")
        .with_auto_commit(false);
    config.keep_worktree = true;
    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();
    let workspace = sandbox.workspace_root().to_path_buf();
    fs::write(workspace.join("README.md"), "uncommitted task changes").unwrap();
    sandbox.cleanup().await.unwrap();
    drop(sandbox);
    assert_eq!(
        fs::read_to_string(workspace.join("README.md")).unwrap(),
        "uncommitted task changes"
    );
    run_git(
        repo.path(),
        &["worktree", "remove", "--force", workspace.to_str().unwrap()],
    );
}

#[tokio::test]
async fn test_worktree_sandbox_lifecycle() {
    let repo_temp = tempdir().unwrap();
    let repo_root = repo_temp.path();
    init_git_repo(repo_root);

    // Create tracked file
    fs::write(repo_root.join("README.md"), "# Original\n").unwrap();
    run_git(repo_root, &["add", "README.md"]);
    run_git(repo_root, &["commit", "-m", "Initial commit"]);

    // Create untracked .env file
    fs::write(repo_root.join(".env"), "SECRET_KEY=12345\n").unwrap();

    // Configure worktree sandbox
    let config = WorktreeConfig::new(repo_root)
        .with_branch("feature/test-worktree")
        .with_untracked_mode(UntrackedFileMode::Symlink);

    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();

    let wt_path = sandbox.workspace_root().to_path_buf();
    assert!(wt_path.exists());
    assert_eq!(sandbox.branch_name(), "feature/test-worktree");

    // Tracked file exists in worktree
    let readme = sandbox.read_file(Path::new("README.md")).await.unwrap();
    assert_eq!(String::from_utf8_lossy(&readme), "# Original\n");

    // Untracked .env was propagated
    let env_content = sandbox.read_file(Path::new(".env")).await.unwrap();
    assert!(String::from_utf8_lossy(&env_content).contains("SECRET_KEY=12345"));

    // Write file in worktree
    sandbox
        .write_file(Path::new("new_file.txt"), b"created in worktree")
        .await
        .unwrap();

    let read_back = sandbox.read_file(Path::new("new_file.txt")).await.unwrap();
    assert_eq!(&read_back, b"created in worktree");

    // Execute command in worktree
    let exec_res = sandbox
        .exec_command("git status --porcelain", &ExecOptions::default())
        .await
        .unwrap();
    assert!(exec_res.stdout.contains("new_file.txt"));

    // Snapshot and restore
    let snap_id = sandbox.snapshot("test-snap").await.unwrap();
    sandbox
        .write_file(Path::new("extra_scratch.txt"), b"scratch")
        .await
        .unwrap();
    assert!(sandbox
        .read_file(Path::new("extra_scratch.txt"))
        .await
        .is_ok());

    sandbox.restore_snapshot(&snap_id).await.unwrap();
    assert!(sandbox
        .read_file(Path::new("extra_scratch.txt"))
        .await
        .is_err());

    // Cleanup
    sandbox.cleanup().await.unwrap();
    assert!(!wt_path.exists());

    // Verify the created file was committed to the branch
    let show_output = Command::new("git")
        .args(["show", "feature/test-worktree:new_file.txt"])
        .current_dir(repo_root)
        .output()
        .expect("git show");
    assert!(
        show_output.status.success(),
        "File should be committed to branch feature/test-worktree"
    );
    assert_eq!(
        String::from_utf8_lossy(&show_output.stdout),
        "created in worktree"
    );
}

#[tokio::test]
async fn untracked_file_mode_copy_isolates_from_source() {
    let repo = tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("README.md"), "base").unwrap();
    run_git(repo.path(), &["add", "README.md"]);
    run_git(repo.path(), &["commit", "-m", "initial"]);

    fs::write(repo.path().join(".env"), "ORIGINAL=1\n").unwrap();

    let config = WorktreeConfig::new(repo.path())
        .with_branch("feature/copy-mode")
        .with_untracked_mode(UntrackedFileMode::Copy)
        .with_auto_commit(false);
    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();

    let copied_env = sandbox.workspace_root().join(".env");
    assert!(copied_env.exists());
    assert!(
        !fs::symlink_metadata(&copied_env)
            .unwrap()
            .file_type()
            .is_symlink(),
        "Copy mode should create a regular file, not a symlink"
    );

    sandbox
        .write_file(Path::new(".env"), b"MODIFIED=2\n")
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo.path().join(".env")).unwrap(),
        "ORIGINAL=1\n"
    );

    sandbox.cleanup().await.unwrap();
}

#[tokio::test]
async fn untracked_file_mode_none_skips_untracked_files() {
    let repo = tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("README.md"), "base").unwrap();
    run_git(repo.path(), &["add", "README.md"]);
    run_git(repo.path(), &["commit", "-m", "initial"]);

    fs::write(repo.path().join(".env"), "SECRET=1\n").unwrap();

    let config = WorktreeConfig::new(repo.path())
        .with_branch("feature/none-mode")
        .with_untracked_mode(UntrackedFileMode::None)
        .with_auto_commit(false);
    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();

    assert!(!sandbox.workspace_root().join(".env").exists());
    sandbox.cleanup().await.unwrap();
}

#[tokio::test]
async fn base_ref_and_export_diff_isolate_branch_history() {
    let repo = tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("base.txt"), "v1\n").unwrap();
    run_git(repo.path(), &["add", "base.txt"]);
    run_git(repo.path(), &["commit", "-m", "v1"]);
    run_git(repo.path(), &["tag", "v1-base"]);

    fs::write(repo.path().join("later.txt"), "v2\n").unwrap();
    run_git(repo.path(), &["add", "later.txt"]);
    run_git(repo.path(), &["commit", "-m", "v2"]);

    let mut config = WorktreeConfig::new(repo.path())
        .with_branch("feature/from-v1")
        .with_auto_commit(false);
    config.base_ref = Some("v1-base".to_string());

    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();

    assert!(sandbox.read_file(Path::new("base.txt")).await.is_ok());
    assert!(
        sandbox.read_file(Path::new("later.txt")).await.is_err(),
        "Worktree started at v1-base should not contain v2 files"
    );

    sandbox
        .write_file(Path::new("base.txt"), b"v1-edited\n")
        .await
        .unwrap();
    let diff = sandbox.export_diff().await.unwrap();
    assert!(diff.contains("-v1"));
    assert!(diff.contains("+v1-edited"));

    sandbox.cleanup().await.unwrap();
}

#[tokio::test]
async fn cleanup_with_keep_branch_false_deletes_branch() {
    let repo = tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("README.md"), "base").unwrap();
    run_git(repo.path(), &["add", "README.md"]);
    run_git(repo.path(), &["commit", "-m", "initial"]);

    let mut config = WorktreeConfig::new(repo.path())
        .with_branch("feature/ephemeral-branch")
        .with_auto_commit(false);
    config.keep_worktree = false;
    config.keep_branch = false;

    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();
    let wt_path = sandbox.workspace_root().to_path_buf();
    assert!(wt_path.exists());

    sandbox.cleanup().await.unwrap();
    assert!(!wt_path.exists());

    let branch_list = Command::new("git")
        .args(["branch", "--list", "feature/ephemeral-branch"])
        .current_dir(repo.path())
        .output()
        .expect("git branch");
    assert!(branch_list.status.success());
    assert!(
        String::from_utf8_lossy(&branch_list.stdout)
            .trim()
            .is_empty(),
        "Branch should be deleted when keep_branch = false"
    );
}

#[tokio::test]
async fn shared_cargo_target_sets_cargo_target_dir() {
    let repo = tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("README.md"), "base").unwrap();
    run_git(repo.path(), &["add", "README.md"]);
    run_git(repo.path(), &["commit", "-m", "initial"]);

    let config = WorktreeConfig::new(repo.path())
        .with_branch("feature/cargo-target")
        .with_auto_commit(false);
    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();

    let out = sandbox
        .exec_command("printf '%s' \"$CARGO_TARGET_DIR\"", &ExecOptions::default())
        .await
        .unwrap();
    assert_eq!(out.exit_code, 0);
    assert_eq!(
        out.stdout,
        repo.path().join("target").to_string_lossy().as_ref()
    );

    sandbox.cleanup().await.unwrap();
}

#[tokio::test]
async fn agent_harness_executes_in_worktree_and_commits_on_cleanup() {
    struct WriteAndFinishPolicy {
        step: AtomicUsize,
    }

    #[async_trait]
    impl AgentPolicy for WriteAndFinishPolicy {
        fn name(&self) -> &str {
            "write-and-finish"
        }

        async fn step(
            &mut self,
            _context: &HarnessContextView,
            _tools: &[ToolDefinition],
        ) -> Result<AgentAction> {
            if self.step.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(AgentAction::CallTools(vec![ToolCallRequest {
                    id: "call-write-1".into(),
                    name: "write_file".into(),
                    arguments: serde_json::json!({
                        "path": "agent_output.txt",
                        "content": "hello from agent in worktree\n"
                    }),
                    error: None,
                    metadata: None,
                }]))
            } else {
                Ok(AgentAction::FinalAnswer("done".into()))
            }
        }
    }

    let repo = tempdir().unwrap();
    init_git_repo(repo.path());
    fs::write(repo.path().join("README.md"), "base").unwrap();
    run_git(repo.path(), &["add", "README.md"]);
    run_git(repo.path(), &["commit", "-m", "initial"]);

    let config = WorktreeConfig::new(repo.path())
        .with_branch("agent/harness-integration")
        .with_commit_message("Commit from AgentHarness worktree test");
    let mut sandbox = WorktreeSandbox::new(config);
    sandbox.initialize().await.unwrap();

    let mut harness = AgentHarness::new(
        WriteAndFinishPolicy {
            step: AtomicUsize::new(0),
        },
        sandbox,
    );
    let task = TaskSpec::new("wt-harness-1", "integration", "Write agent_output.txt");
    let run_res = harness.run_task(&task).await.unwrap();
    assert_eq!(run_res.status, RunStatus::Success);
    assert!(
        !repo.path().join("agent_output.txt").exists(),
        "Main repo working tree must remain untouched"
    );

    harness.sandbox_mut().cleanup().await.unwrap();

    let show = Command::new("git")
        .args(["show", "agent/harness-integration:agent_output.txt"])
        .current_dir(repo.path())
        .output()
        .expect("git show");
    assert!(show.status.success());
    assert_eq!(
        String::from_utf8_lossy(&show.stdout),
        "hello from agent in worktree\n"
    );
}

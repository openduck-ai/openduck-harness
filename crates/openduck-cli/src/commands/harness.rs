use anyhow::{Context, Result};
use clap::{Args, Subcommand};
use openduck::control::harness::resolve_harness_policy;
use openduck_harness::eval::datasets::{load_jsonl_dataset, load_recipe_task};
use openduck_harness::eval::{EvalRunner, EvalRunnerConfig, TaskSpec};
use openduck_harness::policy::adapters::EchoPolicy;
use openduck_harness::policy::AgentPolicy;
use openduck_harness::receipt::build_receipt;
use openduck_harness::replay::{Cassette, ReplayPolicy};
use openduck_harness::runtime::AgentHarness;
use openduck_harness::runtime::TaskExecutionResult;
use openduck_harness::sandbox::local::LocalSandbox;
use openduck_harness::sandbox::SandboxDriver;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Debug, Subcommand)]
pub enum HarnessCommand {
    /// Evaluate a benchmark suite across tasks
    Eval(EvalArgs),

    /// Execute a single task with optional recording
    Run(RunArgs),

    /// Deterministically replay a previously recorded cassette
    Replay(ReplayArgs),

    /// Show recent harness memory monitor events
    MemoryLog(MemoryLogArgs),

    /// Rebuild cost and quality receipts for persisted harness runs
    #[command(
        about = "Rebuild cost and quality receipts for persisted harness runs",
        long_about = "Reads harness run JSON files and writes a receipt onto each run that does not have one.\n\
Runs recorded before receipts existed have no receipt field. Missing per-call cost is estimated\n\
from the canonical pricing registry, the same way a live run prices a call. A stored cost is kept.\n\
Models that do not resolve still get a receipt (files, commits, tests, duration) with no total cost.\n\n\
With no --dir, scans the global runs directory, ./harness_runs, and each project's .goose/harness_runs.\n\
Rewriting a run changes its mtime and size, so the history summary cache refreshes on the next read."
    )]
    BackfillReceipts(BackfillReceiptsArgs),
}

#[derive(Debug, Args)]
pub struct EvalArgs {
    /// Path to the dataset file (.jsonl or recipe .yaml)
    #[arg(short, long)]
    pub dataset: PathBuf,

    /// Number of concurrent tasks to evaluate
    #[arg(short, long, default_value_t = 4)]
    pub concurrency: usize,

    /// Output directory for evaluation report and trajectories
    #[arg(short, long, default_value = "harness_eval_results")]
    pub output_dir: PathBuf,

    /// Maximum turns allowed per task
    #[arg(long, default_value_t = 25)]
    pub max_turns: usize,

    /// Provider to evaluate (e.g., openai, anthropic, google). Defaults to configured provider.
    #[arg(long)]
    pub provider: Option<String>,

    /// Model to evaluate. Defaults to configured model for provider.
    #[arg(long)]
    pub model: Option<String>,

    /// Use lightweight mock EchoPolicy instead of live model
    #[arg(long)]
    pub echo: bool,
}

#[derive(Debug, Args)]
pub struct RunArgs {
    /// Path to a task specification or recipe file
    #[arg(short, long)]
    pub task: Option<PathBuf>,

    /// Direct prompt to execute as a task
    #[arg(short, long)]
    pub prompt: Option<String>,

    /// Path to record cassette output to
    #[arg(long)]
    pub record: Option<PathBuf>,

    /// Maximum turns allowed
    #[arg(long, default_value_t = 25)]
    pub max_turns: usize,

    /// Resume from a previous incomplete or failed task run (run ID or JSON path)
    #[arg(long, visible_alias = "resume")]
    pub continue_from: Option<String>,

    /// Additional turns allocated when continuing a run
    #[arg(long)]
    pub extra_turns: Option<usize>,

    /// Provider to use (e.g., openai, anthropic, google). Defaults to configured provider.
    #[arg(long)]
    pub provider: Option<String>,

    /// Model to use. Defaults to configured model for provider.
    #[arg(long)]
    pub model: Option<String>,

    /// Use lightweight mock EchoPolicy instead of live model
    #[arg(long)]
    pub echo: bool,

    /// Run task inside an isolated Git worktree on a separate branch
    #[arg(long)]
    pub worktree: bool,

    /// Custom branch name for worktree task (defaults to agent/task-<id>)
    #[arg(long)]
    pub worktree_branch: Option<String>,

    /// Keep worktree directory after task completion for inspection
    #[arg(long)]
    pub keep_worktree: bool,
}

#[derive(Debug, Args)]
pub struct MemoryLogArgs {
    /// Number of recent events to show
    #[arg(long, default_value_t = 100)]
    pub limit: usize,

    /// Print the log as JSON
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct BackfillReceiptsArgs {
    /// Runs directory, project root, or a single run JSON file. Repeatable.
    /// When omitted, scans the global runs directory, ./harness_runs, and
    /// each known project's .goose/harness_runs.
    #[arg(long, action = clap::ArgAction::Append)]
    pub dir: Vec<PathBuf>,

    /// Rebuild receipts even when one is already stored.
    /// Existing per-call costs are kept.
    #[arg(long)]
    pub force: bool,

    /// Report what would change without writing files
    #[arg(long)]
    pub dry_run: bool,

    /// Print the summary as JSON
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct ReplayArgs {
    /// Path to the recorded cassette file (.json)
    #[arg(short, long)]
    pub cassette: PathBuf,

    /// Optional path to task recipe or dataset file to replay against
    #[arg(short, long)]
    pub task: Option<PathBuf>,
}

pub async fn handle_harness_command(command: HarnessCommand) -> Result<()> {
    match command {
        HarnessCommand::Eval(args) => handle_eval(args).await,
        HarnessCommand::Run(args) => handle_run(args).await,
        HarnessCommand::Replay(args) => handle_replay(args).await,
        HarnessCommand::MemoryLog(args) => handle_memory_log(args),
        HarnessCommand::BackfillReceipts(args) => handle_backfill_receipts(args),
    }
}

fn handle_backfill_receipts(args: BackfillReceiptsArgs) -> Result<()> {
    let report = openduck::control::harness::backfill_receipts(
        &openduck::control::harness::ReceiptBackfillOptions {
            dirs: args.dir,
            force: args.force,
            dry_run: args.dry_run,
            progress: !args.json,
        },
    )?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        let verb = if report.dry_run {
            "Would update"
        } else {
            "Updated"
        };
        println!("Scanned {}", report.scanned);
        println!("{verb} {}", report.updated);
        println!("Skipped {}", report.skipped);
        println!("Failed {}", report.failed);
        println!("With cost {}", report.priced);
        println!("Without cost {}", report.unpriced);
        for warning in &report.warnings {
            println!("warning: {warning}");
        }
        for error in &report.errors {
            println!("error: {error}");
        }
    }
    if report.failed > 0 {
        anyhow::bail!("{} run file(s) failed", report.failed);
    }
    Ok(())
}

fn handle_memory_log(args: MemoryLogArgs) -> Result<()> {
    let view = openduck::memory_log::recent_recorded(args.limit);
    if args.json {
        println!("{}", serde_json::to_string_pretty(&view)?);
        return Ok(());
    }
    println!("blocked: {}", if view.blocked { "yes" } else { "no" });
    println!("log: {}", view.path);
    if view.entries.is_empty() {
        println!("No memory monitor events recorded.");
        return Ok(());
    }
    for entry in &view.entries {
        println!(
            "{} {} {} {}",
            entry.at, entry.level, entry.event, entry.message
        );
    }
    Ok(())
}

async fn handle_eval(args: EvalArgs) -> Result<()> {
    println!("Loading benchmark dataset from: {:?}", args.dataset);

    let items = if args.dataset.extension().and_then(|e| e.to_str()) == Some("yaml")
        || args.dataset.extension().and_then(|e| e.to_str()) == Some("yml")
    {
        let item = load_recipe_task(&args.dataset).await?;
        vec![item]
    } else {
        load_jsonl_dataset(&args.dataset).await?
    };

    println!("Loaded {} tasks to evaluate.", items.len());

    let config = EvalRunnerConfig {
        concurrency: args.concurrency,
        output_dir: args.output_dir.clone(),
        max_turns: args.max_turns,
    };

    let runner = EvalRunner::new(config);
    let suite_name = args
        .dataset
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "benchmark".into());

    let report = if args.echo {
        println!("Evaluating with Mock EchoPolicy...");
        runner
            .run_suite(&suite_name, items, EchoPolicy::default)
            .await?
    } else {
        let goose_policy =
            resolve_harness_policy(args.provider.as_deref(), args.model.as_deref()).await?;
        println!("Evaluating with Goose Agent ({})", goose_policy.name());
        let policy_template = goose_policy.clone();
        runner
            .run_suite(&suite_name, items, move || policy_template.clone())
            .await?
    };

    println!("\n=== Evaluation Summary ===");
    println!("Total Tasks:    {}", report.metrics.total_tasks);
    println!("Passed Tasks:   {}", report.metrics.passed_tasks);
    println!("Failed Tasks:   {}", report.metrics.failed_tasks);
    println!("Pass Rate:      {:.2}%", report.metrics.pass_rate * 100.0);
    println!("Avg Duration:   {:.2} ms", report.metrics.avg_duration_ms);
    println!("Total Tools:    {}", report.metrics.total_tool_calls);
    println!(
        "\nReport written to: {:?}",
        args.output_dir.join("eval_report.json")
    );

    Ok(())
}

fn print_receipt(res: &TaskExecutionResult) {
    let completed_subtasks = res
        .continuation
        .as_ref()
        .map(|c| c.completed_subtasks.clone())
        .unwrap_or_default();
    let receipt = build_receipt(
        &res.task_id,
        res.status,
        res.duration_ms,
        res.step_count,
        res.tool_calls_count,
        &res.trajectory.steps,
        res.provider_stats.as_ref(),
        &completed_subtasks,
    );
    println!();
    println!("{}", openduck_harness::receipt::render_terminal(&receipt));
}

async fn handle_run(args: RunArgs) -> Result<()> {
    let (continuation, previous_task_id) = if let Some(ref run_id) = args.continue_from {
        let history = openduck::control::harness::read_history_run(run_id, &[])?;
        let cp = history.continuation.unwrap_or_else(|| {
            openduck_harness::checkpoint_from_trajectory(
                &history.task_id,
                run_id,
                history.status,
                history.final_answer.clone(),
                &history.trajectory.steps,
            )
        });
        println!(
            "Resuming from previous run '{}' (task '{}', stopped at step {})",
            run_id, cp.task_id, cp.step_count
        );
        (Some(cp), Some(history.task_id))
    } else {
        (None, None)
    };

    let task_spec = if let Some(task_file) = &args.task {
        if task_file.extension().and_then(|e| e.to_str()) == Some("yaml")
            || task_file.extension().and_then(|e| e.to_str()) == Some("yml")
        {
            let item = load_recipe_task(task_file).await?;
            item.task
        } else {
            let items = load_jsonl_dataset(task_file).await?;
            items
                .into_iter()
                .next()
                .map(|i| i.task)
                .context("Dataset contains no tasks")?
        }
    } else if let Some(ref prompt) = args.prompt {
        TaskSpec::new("cli-task", "cli-adhoc", prompt)
    } else if let Some(ref tid) = previous_task_id {
        TaskSpec::new(tid, "cli-resumed", tid)
    } else {
        anyhow::bail!(
            "Must provide either --task <path>, --prompt <text>, or --continue-from <run_id>"
        );
    };

    let sandbox: Box<dyn SandboxDriver> = if args.worktree {
        let repo_root = std::env::current_dir()?;
        let branch = args
            .worktree_branch
            .clone()
            .unwrap_or_else(|| format!("agent/task-{}", task_spec.id.replace('/', "-")));
        let mut wt_config =
            openduck_harness::sandbox::WorktreeConfig::new(repo_root).with_branch(branch);
        wt_config.keep_worktree = args.keep_worktree;
        wt_config.commit_message = Some(format!("Task {}: completed", task_spec.id));
        let mut wt = openduck_harness::sandbox::WorktreeSandbox::new(wt_config);
        wt.initialize().await?;
        println!("Initialized Git worktree at: {:?}", wt.worktree_path());
        println!("Task running on isolated branch: '{}'", wt.branch_name());
        Box::new(wt)
    } else {
        let mut s = LocalSandbox::ephemeral()?;
        s.initialize().await?;
        Box::new(s)
    };

    if args.echo {
        let base_policy = EchoPolicy::default();
        if let Some(record_path) = args.record {
            let mut cas_obj = Cassette::new(&task_spec.id);
            cas_obj.task_spec = Some(task_spec.clone());
            let cassette = Arc::new(Mutex::new(cas_obj));
            let policy = ReplayPolicy::new_record(base_policy, cassette.clone());
            let mut harness = AgentHarness::new(policy, sandbox)
                .with_max_turns(args.max_turns)
                .with_continuation(continuation)
                .with_extra_turns(args.extra_turns);

            println!(
                "Running task '{}' with cassette recording (EchoPolicy)...",
                task_spec.id
            );
            let run_res = harness.run_task(&task_spec).await;
            let _ = harness.sandbox_mut().cleanup().await;
            let res = run_res?;

            let cas = cassette.lock().await;
            cas.save_to_file(&record_path).await?;
            println!("Cassette saved to {:?}", record_path);
            println!("Task finished with status: {:?}", res.status);
            print_receipt(&res);
            if let Some(ans) = res.final_answer {
                println!("\nConclusion:\n{}", ans);
            }
        } else {
            let mut harness = AgentHarness::new(base_policy, sandbox)
                .with_max_turns(args.max_turns)
                .with_continuation(continuation)
                .with_extra_turns(args.extra_turns);
            println!("Running task '{}' with EchoPolicy...", task_spec.id);
            let run_res = harness.run_task(&task_spec).await;
            let _ = harness.sandbox_mut().cleanup().await;
            let res = run_res?;
            println!("Task finished with status: {:?}", res.status);
            print_receipt(&res);
            if let Some(ans) = res.final_answer {
                println!("\nConclusion:\n{}", ans);
            }
        }
    } else {
        let base_policy =
            resolve_harness_policy(args.provider.as_deref(), args.model.as_deref()).await?;
        println!(
            "Running task '{}' with Goose Agent ({})",
            task_spec.id,
            base_policy.name()
        );

        if let Some(record_path) = args.record {
            let mut cas_obj = Cassette::new(&task_spec.id);
            cas_obj.task_spec = Some(task_spec.clone());
            let cassette = Arc::new(Mutex::new(cas_obj));
            let policy = ReplayPolicy::new_record(base_policy, cassette.clone());
            let tui_ext = Arc::new(
                openduck::control::tui_agent_extension::TuiAgentHarnessExtension::new(
                    openduck::control::terminal::get_tui_session_manager(),
                ),
            );
            let mut harness = AgentHarness::new(policy, sandbox)
                .with_max_turns(args.max_turns)
                .with_continuation(continuation)
                .with_extra_turns(args.extra_turns)
                .with_tool_extension(tui_ext);

            let run_res = harness.run_task(&task_spec).await;
            let _ = harness.sandbox_mut().cleanup().await;
            let res = run_res?;

            let cas = cassette.lock().await;
            cas.save_to_file(&record_path).await?;
            println!("Cassette saved to {:?}", record_path);
            println!("Task finished with status: {:?}", res.status);
            print_receipt(&res);
            if let Some(ans) = res.final_answer {
                println!("\nConclusion:\n{}", ans);
            }
        } else {
            let tui_ext = Arc::new(
                openduck::control::tui_agent_extension::TuiAgentHarnessExtension::new(
                    openduck::control::terminal::get_tui_session_manager(),
                ),
            );
            let mut harness = AgentHarness::new(base_policy, sandbox)
                .with_max_turns(args.max_turns)
                .with_continuation(continuation)
                .with_extra_turns(args.extra_turns)
                .with_tool_extension(tui_ext);
            let run_res = harness.run_task(&task_spec).await;
            let _ = harness.sandbox_mut().cleanup().await;
            let res = run_res?;
            println!("Task finished with status: {:?}", res.status);
            print_receipt(&res);
            if let Some(ans) = res.final_answer {
                println!("\nConclusion:\n{}", ans);
            }
        }
    }

    Ok(())
}

async fn handle_replay(args: ReplayArgs) -> Result<()> {
    println!("Loading cassette from {:?}", args.cassette);
    let cassette = Cassette::load_from_file(&args.cassette).await?;

    let task_spec = if let Some(task_file) = args.task {
        if task_file.extension().and_then(|e| e.to_str()) == Some("yaml")
            || task_file.extension().and_then(|e| e.to_str()) == Some("yml")
        {
            let item = load_recipe_task(&task_file).await?;
            item.task
        } else {
            let items = load_jsonl_dataset(&task_file).await?;
            items
                .into_iter()
                .next()
                .map(|i| i.task)
                .context("Dataset contains no tasks")?
        }
    } else if let Some(spec) = &cassette.task_spec {
        spec.clone()
    } else {
        TaskSpec::new(&cassette.name, "replay", "Offline deterministic replay")
    };

    let cassette_arc = Arc::new(Mutex::new(cassette));
    let replay_policy: ReplayPolicy<EchoPolicy> = ReplayPolicy::new_replay(cassette_arc);
    let mut sandbox = LocalSandbox::ephemeral()?;
    sandbox.initialize().await?;

    let mut harness = AgentHarness::new(replay_policy, sandbox);
    println!(
        "Starting offline replay execution for task '{}'...",
        task_spec.id
    );
    let run_res = harness.run_task(&task_spec).await;
    let _ = harness.sandbox_mut().cleanup().await;
    let res = run_res?;
    println!("Replay finished successfully with status: {:?}", res.status);
    print_receipt(&res);
    if let Some(ans) = res.final_answer {
        println!("Replayed Answer:\n{}", ans);
    }

    Ok(())
}

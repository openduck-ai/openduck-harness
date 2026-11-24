use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use async_trait::async_trait;
use openduck::control::project_harness::draft_with_tui_service;
use openduck::control::tui_management::{SqliteTuiStore, TuiManagementService};
use openduck_harness::project::{ProjectTaskDefinition, ProjectTaskStore, TaskDraftMessage};
use openduck_mcp::tui_session::{MultiplexerBackend, TuiSessionManager};

#[derive(Default)]
struct ScriptedPane {
    screen: String,
    transitions: VecDeque<String>,
    pasted: Vec<String>,
    responses: VecDeque<String>,
    alive: bool,
}

#[derive(Default)]
struct ScriptedTuiBackend {
    panes: Mutex<HashMap<String, ScriptedPane>>,
    queued_responses: Mutex<VecDeque<String>>,
}

impl ScriptedTuiBackend {
    fn new(responses: Vec<String>) -> Self {
        Self {
            panes: Mutex::new(HashMap::new()),
            queued_responses: Mutex::new(VecDeque::from(responses)),
        }
    }
}

#[async_trait]
impl MultiplexerBackend for ScriptedTuiBackend {
    async fn spawn_pane(
        &self,
        id: &str,
        _cmd: &[String],
        _cwd: &Path,
        _cols: u16,
        _rows: u16,
        _env_vars: &[(String, String)],
    ) -> Result<u32> {
        let mut responses = VecDeque::new();
        if let Ok(mut q) = self.queued_responses.lock() {
            responses.extend(q.drain(..));
        }
        let mut guard = self.panes.lock().unwrap();
        guard.insert(
            id.to_string(),
            ScriptedPane {
                screen: "OpenAI Codex\n────────────────────────────────────────────\n>\n────────────────────────────────────────────".to_string(),
                transitions: VecDeque::new(),
                pasted: Vec::new(),
                responses,
                alive: true,
            },
        );
        Ok(42_001)
    }

    async fn paste_text(&self, id: &str, text: &str, _bracketed: bool) -> Result<()> {
        let mut guard = self.panes.lock().unwrap();
        let pane = guard
            .get_mut(id)
            .ok_or_else(|| anyhow!("pane {id} not found"))?;
        pane.pasted.push(text.to_string());
        pane.screen = format!(
            "────────────────────────────────────────────\n> {text}\n────────────────────────────────────────────"
        );
        Ok(())
    }

    async fn send_keys(&self, id: &str, keys: &[String]) -> Result<()> {
        let mut guard = self.panes.lock().unwrap();
        let pane = guard
            .get_mut(id)
            .ok_or_else(|| anyhow!("pane {id} not found"))?;
        if keys.iter().any(|k| k == "Enter") {
            let prompt = pane.pasted.last().cloned().unwrap_or_default();
            let reply = pane
                .responses
                .pop_front()
                .unwrap_or_else(|| "{}".to_string());
            pane.screen = "OpenAI Codex\n• Working (esc to interrupt)".to_string();
            pane.transitions
                .push_back("OpenAI Codex\n• Working (esc to interrupt)".to_string());
            pane.transitions.push_back(format!(
                "> {prompt}\n{reply}\n────────────────────────────────────────────\n>\n────────────────────────────────────────────"
            ));
        }
        Ok(())
    }

    async fn capture_screen(
        &self,
        id: &str,
        _include_ansi: bool,
        _scrollback_lines: Option<i32>,
    ) -> Result<String> {
        let mut guard = self.panes.lock().unwrap();
        let pane = guard
            .get_mut(id)
            .ok_or_else(|| anyhow!("pane {id} not found"))?;
        if let Some(next) = pane.transitions.pop_front() {
            pane.screen = next;
        }
        Ok(pane.screen.clone())
    }

    async fn history_size(&self, _id: &str) -> Result<usize> {
        Ok(0)
    }

    async fn is_alive(&self, id: &str) -> Result<bool> {
        let guard = self.panes.lock().unwrap();
        Ok(guard.get(id).is_some_and(|p| p.alive))
    }

    async fn resize(&self, _id: &str, _cols: u16, _rows: u16) -> Result<()> {
        Ok(())
    }

    async fn kill_pane(&self, id: &str) -> Result<()> {
        let mut guard = self.panes.lock().unwrap();
        if let Some(pane) = guard.get_mut(id) {
            pane.alive = false;
        }
        Ok(())
    }

    fn attach_command(&self, id: &str) -> String {
        format!("tmux attach -t {id}")
    }
}

#[tokio::test]
async fn integration_draft_project_task_using_tui_agent_and_create_task() {
    let temp = tempfile::tempdir().expect("tempdir");
    let root = temp.path();

    let turn1_reply = concat!(
        "Here is your drafted task:\n",
        "```json\n",
        "│ {\"reply\": \"Drafted a focused fix for the parser.\", ",
        "\"draft\": {\"id\": \"task-fix-parser\", \"name\": \"Fix\n",
        "│ parser\", \"category\": \"bug\", \"tags\": [\"parser\"], ",
        "\"prompt\": \"Fix the\n",
        "│ JSON parser in task_draft.rs\", \"maxTurns\": 24, ",
        "\"timeoutSeconds\": 300, \"largeTask\": false, ",
        "\"complexity\": \"simple\", \"reasoning\": \"Single-file fix.\", ",
        "\"subtasks\": []}} │\n",
        "```\n",
        "Let me know if you want to split it."
    );

    let turn2_reply = concat!(
        "```json\n",
        "{\"reply\":\"Split into two subtasks.\",\"draft\":{\"id\":\"task-fix-parser\",\"name\":\"Fix parser\",\"category\":\"bug\",\"tags\":[\"parser\"],\"prompt\":\"Fix the JSON parser in task_draft.rs\",\"maxTurns\":32,\"timeoutSeconds\":600,\"largeTask\":true,\"complexity\":\"medium\",\"reasoning\":\"Two ordered steps.\",\"subtasks\":[{\"id\":\"subtask-1\",\"title\":\"Update parser\",\"description\":\"Handle wrapped TUI JSON\",\"maxTurns\":16,\"expectedOutputs\":[{\"description\":\"task_draft.rs updated\",\"kind\":\"file\",\"filePath\":\"crates/openduck-harness/src/project/task_draft.rs\"}]},{\"id\":\"subtask-2\",\"title\":\"Run tests\",\"description\":\"Run cargo test\",\"maxTurns\":16,\"expectedOutputs\":[{\"description\":\"tests pass\",\"kind\":\"command\",\"command\":\"cargo test -p openduck-harness task_draft\"}]}]}}\n",
        "```"
    );

    let backend = Arc::new(ScriptedTuiBackend::new(vec![
        turn1_reply.to_string(),
        turn2_reply.to_string(),
    ]));
    let store = Arc::new(SqliteTuiStore::open(":memory:").await.expect("sqlite"));
    let session_mgr = Arc::new(TuiSessionManager::with_backend(backend));
    let service = TuiManagementService::new(store, session_mgr);

    let messages1 = vec![TaskDraftMessage {
        role: "user".to_string(),
        content: "Fix the JSON parser in task_draft.rs".to_string(),
    }];

    let (turn1, session_id) = draft_with_tui_service(
        &service,
        "demo-proj",
        root,
        "codex",
        None,
        &messages1,
        None,
        500,
    )
    .await
    .expect("turn 1 should succeed");

    let session_id = session_id.expect("live session_id");
    assert_eq!(turn1.reply, "Drafted a focused fix for the parser.");
    let draft1 = turn1.draft.expect("draft 1");
    assert_eq!(draft1.id, "task-fix-parser");
    assert!(!draft1.large_task);

    let messages2 = vec![
        messages1[0].clone(),
        TaskDraftMessage {
            role: "assistant".to_string(),
            content: turn1.reply.clone(),
        },
        TaskDraftMessage {
            role: "user".to_string(),
            content: "Split this into subtasks.".to_string(),
        },
    ];

    let (turn2, session_id2) = draft_with_tui_service(
        &service,
        "demo-proj",
        root,
        "codex",
        Some(&session_id),
        &messages2,
        Some(&draft1),
        500,
    )
    .await
    .expect("turn 2 should succeed");

    assert_eq!(session_id2.as_deref(), Some(session_id.as_str()));
    assert_eq!(turn2.reply, "Split into two subtasks.");
    let draft2 = turn2.draft.expect("draft 2");
    assert!(draft2.large_task);
    assert_eq!(draft2.subtasks.len(), 2);

    // Create the project task from the drafted result and verify persistence.
    let tasks_dir = root.join(".openduck/tasks");
    let definition = ProjectTaskDefinition {
        id: draft2.id.clone(),
        name: Some(draft2.name.clone()),
        category: draft2.category.clone(),
        tags: draft2.tags.clone(),
        prompt: draft2.prompt.clone(),
        environment: None,
        verifier: None,
        max_turns: Some(draft2.max_turns),
        timeout_seconds: Some(draft2.timeout_seconds),
        cron: None,
        schedule_paused: false,
        dynamic_prompt: false,
        subtasks: Some(draft2.subtasks.clone()),
        provider: None,
        model: None,
        secondary_provider: None,
        secondary_model: None,
    };
    ProjectTaskStore::save_task(&tasks_dir, &definition)
        .await
        .expect("save task");

    let loaded = ProjectTaskStore::get_task(&tasks_dir, &draft2.id)
        .await
        .expect("load task");
    assert_eq!(loaded.id, "task-fix-parser");
    assert_eq!(loaded.subtasks.as_ref().map(Vec::len), Some(2));
    assert_eq!(loaded.prompt, "Fix the JSON parser in task_draft.rs");

    let _ = service
        .stop_session(&session_id, Some("test_cleanup"))
        .await;
}

#[tokio::test]
async fn integration_draft_project_task_using_agy_scripted_and_create_task() {
    let temp = tempfile::tempdir().expect("tempdir");
    let root = temp.path();

    let agy_reply = concat!(
        "```json\n",
        "{\"reply\":\"Drafted typo fix.\",\"draft\":{\"id\":\"task-fix-typo\",\"name\":\"Fix typo\",\"category\":\"bug\",\"tags\":[\"docs\"],\"prompt\":\"Fix typo in README.md\",\"maxTurns\":12,\"timeoutSeconds\":180,\"largeTask\":false,\"complexity\":\"simple\",\"reasoning\":\"Single file typo fix.\",\"subtasks\":[]}}\n",
        "```"
    );

    let backend = Arc::new(ScriptedTuiBackend::new(vec![agy_reply.to_string()]));
    let store = Arc::new(SqliteTuiStore::open(":memory:").await.expect("sqlite"));
    let session_mgr = Arc::new(TuiSessionManager::with_backend(backend));
    let service = TuiManagementService::new(store, session_mgr);

    let messages = vec![TaskDraftMessage {
        role: "user".to_string(),
        content: "Fix the typo in README.md".to_string(),
    }];

    let (turn, session_id) = draft_with_tui_service(
        &service,
        "demo-agy-proj",
        root,
        "agy",
        None,
        &messages,
        None,
        100,
    )
    .await
    .expect("agy draft should succeed");

    let session_id = session_id.expect("live session_id");
    assert_eq!(turn.reply, "Drafted typo fix.");
    let draft = turn.draft.expect("agy draft");
    assert_eq!(draft.id, "task-fix-typo");

    let tasks_dir = root.join(".openduck/tasks");
    let definition = ProjectTaskDefinition {
        id: draft.id.clone(),
        name: Some(draft.name.clone()),
        category: draft.category.clone(),
        tags: draft.tags.clone(),
        prompt: draft.prompt.clone(),
        environment: None,
        verifier: None,
        max_turns: Some(draft.max_turns),
        timeout_seconds: Some(draft.timeout_seconds),
        cron: None,
        schedule_paused: false,
        dynamic_prompt: false,
        subtasks: None,
        provider: None,
        model: None,
        secondary_provider: None,
        secondary_model: None,
    };
    ProjectTaskStore::save_task(&tasks_dir, &definition)
        .await
        .expect("save task");

    let loaded = ProjectTaskStore::get_task(&tasks_dir, &draft.id)
        .await
        .expect("load task");
    assert_eq!(loaded.id, "task-fix-typo");
    assert_eq!(loaded.prompt, "Fix typo in README.md");

    let _ = service
        .stop_session(&session_id, Some("test_cleanup"))
        .await;
}

#[tokio::test]
#[ignore = "requires live agy CLI and quota"]
async fn integration_live_draft_project_task_using_agy() {
    let temp = tempfile::tempdir().expect("tempdir");
    let root = temp.path();

    let store = Arc::new(SqliteTuiStore::open(":memory:").await.expect("sqlite"));
    let socket = format!("openduck-test-agy-{}", std::process::id());
    let session_mgr = Arc::new(TuiSessionManager::new(socket));
    let service = TuiManagementService::new(store, session_mgr);

    let messages = vec![TaskDraftMessage {
        role: "user".to_string(),
        content: "Fix the typo in README.md where 'teh' is misspelled.".to_string(),
    }];

    let (turn, session_id) = draft_with_tui_service(
        &service,
        "live-agy-proj",
        &std::env::current_dir().expect("cwd"),
        "agy",
        None,
        &messages,
        None,
        100,
    )
    .await
    .expect("live agy draft should succeed");

    println!("LIVE AGY REPLY: {}", turn.reply);
    println!("LIVE AGY DRAFT: {:?}", turn.draft);

    if turn.draft.is_none() {
        if let Some(sid) = session_id.as_deref() {
            if let Ok(handle) = service.session_manager.get_session(sid).await {
                if let Ok(read) = handle.read_state(Some(120), true).await {
                    println!("LIVE AGY STATE: {:?}", read.state);
                    println!("LIVE AGY SOURCE: {}", read.extraction_source);
                    println!("LIVE AGY SCREEN:\n{}", read.screen_snapshot);
                }
            }
        }
    }

    if let Some(sid) = session_id.as_deref() {
        let _ = service.stop_session(sid, Some("live_test_cleanup")).await;
    }

    let draft = turn.draft.expect("live agy should produce a TaskDraft");
    let tasks_dir = root.join(".openduck/tasks");
    let definition = ProjectTaskDefinition {
        id: draft.id.clone(),
        name: Some(draft.name.clone()),
        category: draft.category.clone(),
        tags: draft.tags.clone(),
        prompt: draft.prompt.clone(),
        environment: None,
        verifier: None,
        max_turns: Some(draft.max_turns),
        timeout_seconds: Some(draft.timeout_seconds),
        cron: None,
        schedule_paused: false,
        dynamic_prompt: false,
        subtasks: if draft.large_task && draft.subtasks.len() >= 2 {
            Some(draft.subtasks.clone())
        } else {
            None
        },
        provider: None,
        model: None,
        secondary_provider: None,
        secondary_model: None,
    };
    ProjectTaskStore::save_task(&tasks_dir, &definition)
        .await
        .expect("save live agy task");
    let loaded = ProjectTaskStore::get_task(&tasks_dir, &draft.id)
        .await
        .expect("load live agy task");
    assert_eq!(loaded.id, draft.id);
    assert!(!loaded.prompt.trim().is_empty());
}

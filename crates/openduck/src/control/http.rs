use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path as AxumPath, Query, State},
    http::{header, StatusCode},
    response::Response,
    routing::{get, patch, post, put},
    Json, Router,
};
use chrono::{TimeZone, Utc};
use serde::{Deserialize, Serialize};

use super::app_config::{self, AppConfigError};
use super::insight::{inspect_project, ProjectInsight};
use super::jobs::{JobRun, SqliteJobRunStore};
use super::project_roots::ProjectRootsStore;
use super::projects::{
    validate_project_metadata, validate_project_slug, ProjectKind, ProjectMetadata, ProjectStatus,
};
use crate::recipe::validate_recipe::validate_recipe_template_from_content;
use crate::recipe::Recipe;
use crate::scheduler::{get_default_scheduled_recipes_dir, ScheduledJob, SchedulerError};
use crate::session::session_manager::{SessionListFilters, SessionListPageQuery, SessionType};
use crate::session::{Session, SessionManager};
use crate::sources;
use openduck_sdk_types::custom_requests::SourceType;

const PROJECT_SESSION_TYPES: [SessionType; 3] =
    [SessionType::User, SessionType::Scheduled, SessionType::Acp];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDto {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub path: String,
    pub working_dirs: Vec<String>,
    pub kind: ProjectKind,
    pub language: Option<String>,
    pub status: ProjectStatus,
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email_recipients: Option<Vec<String>>,
    pub notes: String,
    pub source_path: String,
    pub last_activity_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRequest {
    pub slug: String,
    pub title: Option<String>,
    #[serde(default)]
    pub description: String,
    pub path: String,
    pub kind: ProjectKind,
    pub language: Option<String>,
    pub status: ProjectStatus,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub email_recipients: Option<Vec<String>>,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub allow_untrusted_path: bool,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPatch {
    pub title: Option<String>,
    pub description: Option<String>,
    pub path: Option<String>,
    pub kind: Option<ProjectKind>,
    pub language: Option<String>,
    pub status: Option<ProjectStatus>,
    pub tags: Option<Vec<String>>,
    pub email_recipients: Option<Vec<String>>,
    pub notes: Option<String>,
    #[serde(default)]
    pub allow_untrusted_path: bool,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ProjectListQuery {
    status: Option<ProjectStatus>,
    kind: Option<ProjectKind>,
    tag: Option<String>,
    q: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LimitQuery {
    limit: Option<usize>,
    page: Option<usize>,
    #[serde(alias = "pageSize", alias = "page_size")]
    page_size: Option<usize>,
    offset: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateJobRequest {
    id: String,
    cron: String,
    recipe: Recipe,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct JobPatch {
    cron: Option<String>,
    paused: Option<bool>,
    recipe: Option<Recipe>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JobDto {
    id: String,
    source: String,
    cron: String,
    last_run: Option<String>,
    currently_running: bool,
    paused: bool,
    current_session_id: Option<String>,
    process_start_time: Option<String>,
    project_id: Option<String>,
    working_dir: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionSummary {
    id: String,
    name: String,
    updated_at: String,
    session_type: String,
}

fn bad(error: impl ToString) -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({"error": error.to_string()})),
    )
}

fn not_found(error: impl ToString) -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(serde_json::json!({"error": error.to_string()})),
    )
}

fn conflict(body: serde_json::Value) -> (StatusCode, Json<serde_json::Value>) {
    (StatusCode::CONFLICT, Json(body))
}

fn server_error(error: impl ToString) -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(serde_json::json!({"error": error.to_string()})),
    )
}

fn session_manager(server: &crate::acp::server_factory::AcpServer) -> SessionManager {
    SessionManager::new(server.data_dir().to_path_buf())
}

async fn require_scheduler(
    server: &crate::acp::server_factory::AcpServer,
) -> Result<Arc<dyn crate::scheduler_trait::SchedulerTrait>, (StatusCode, Json<serde_json::Value>)>
{
    server
        .scheduler()
        .await
        .map_err(bad)?
        .ok_or_else(|| bad(anyhow::anyhow!("scheduler is disabled")))
}

fn job_dto(job: &ScheduledJob) -> JobDto {
    JobDto {
        id: job.id.clone(),
        source: job.source.clone(),
        cron: job.cron.clone(),
        last_run: job.last_run.map(|value| value.to_rfc3339()),
        currently_running: job.currently_running,
        paused: job.paused,
        current_session_id: job.current_session_id.clone(),
        process_start_time: job.process_start_time.map(|value| value.to_rfc3339()),
        project_id: job.project_id.clone(),
        working_dir: job.working_dir.clone(),
    }
}

fn project_dto(
    entry: &openduck_sdk_types::custom_requests::SourceEntry,
) -> Result<ProjectDto, String> {
    let dirs: Vec<String> = entry
        .properties
        .get("workingDirs")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let kind = entry
        .properties
        .get("kind")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or(ProjectKind::Other);
    let status = entry
        .properties
        .get("status")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or(ProjectStatus::Active);
    Ok(ProjectDto {
        slug: entry.name.clone(),
        title: entry
            .properties
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or(&entry.name)
            .to_string(),
        description: entry.description.clone(),
        path: dirs.first().cloned().unwrap_or_default(),
        working_dirs: dirs,
        kind,
        language: entry
            .properties
            .get("language")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        status,
        tags: entry
            .properties
            .get("tags")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or_default(),
        email_recipients: entry
            .properties
            .get("emailRecipients")
            .or_else(|| entry.properties.get("email_recipients"))
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| e.to_string())?,
        notes: entry.content.clone(),
        source_path: entry.path.clone(),
        last_activity_at: None,
    })
}

fn properties(req: &ProjectRequest, path: String) -> HashMap<String, serde_json::Value> {
    let mut p = HashMap::new();
    p.insert("workingDirs".into(), serde_json::json!([path]));
    p.insert("kind".into(), serde_json::to_value(&req.kind).unwrap());
    p.insert("status".into(), serde_json::to_value(&req.status).unwrap());
    p.insert("tags".into(), serde_json::to_value(&req.tags).unwrap());
    if let Some(language) = &req.language {
        p.insert("language".into(), serde_json::json!(language));
    }
    if let Some(title) = &req.title {
        p.insert("title".into(), serde_json::json!(title));
    }
    if let Some(recipients) = &req.email_recipients {
        p.insert("emailRecipients".into(), serde_json::json!(recipients));
    }
    p
}

fn session_summary(session: &Session) -> SessionSummary {
    SessionSummary {
        id: session.id.clone(),
        name: session.name.clone(),
        updated_at: session.updated_at.to_rfc3339(),
        session_type: session.session_type.to_string(),
    }
}

async fn project_sessions(
    server: &crate::acp::server_factory::AcpServer,
    slug: &str,
    path: &str,
    limit: usize,
    only_sessions_with_messages: bool,
) -> Result<Vec<Session>, (StatusCode, Json<serde_json::Value>)> {
    let working_dir = PathBuf::from(path);
    session_manager(server)
        .list_sessions_paged(SessionListPageQuery {
            filters: SessionListFilters {
                types: Some(&PROJECT_SESSION_TYPES),
                project_id: Some(slug),
                project_working_dir: (!path.is_empty()).then_some(working_dir.as_path()),
                only_sessions_with_messages,
                exclude_archived: true,
                ..Default::default()
            },
            cursor: None,
            page_size: limit.max(1),
            include_last_message_snippet: false,
        })
        .await
        .map(|page| page.sessions)
        .map_err(server_error)
}

async fn fetch_last_activity(
    server: &crate::acp::server_factory::AcpServer,
    slug: &str,
    path: &str,
) -> Option<String> {
    if let Ok(sessions) = project_sessions(server, slug, path, 1, false).await {
        sessions
            .first()
            .map(|session| session.updated_at.to_rfc3339())
    } else {
        None
    }
}

async fn attach_last_activity(
    server: &crate::acp::server_factory::AcpServer,
    project: &mut ProjectDto,
) {
    project.last_activity_at = fetch_last_activity(server, &project.slug, &project.path).await;
}

async fn job_store(
    server: &crate::acp::server_factory::AcpServer,
) -> Result<SqliteJobRunStore, (StatusCode, Json<serde_json::Value>)> {
    SqliteJobRunStore::open(server.data_dir().join("control.db"))
        .await
        .map_err(server_error)
}

fn validate_job_id(id: &str) -> Result<(), String> {
    let is_valid = !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ' ');
    if is_valid {
        Ok(())
    } else {
        Err(
            "Job id must use only alphanumeric characters, hyphens, underscores, or spaces"
                .to_string(),
        )
    }
}

fn validate_job_recipe(recipe: &Recipe) -> Result<(), String> {
    if recipe.check_for_security_warnings() {
        return Err(
            "This recipe contains hidden characters that could be malicious. Please remove them before trying to save."
                .to_string(),
        );
    }
    let yaml = recipe.to_yaml().map_err(|error| error.to_string())?;
    validate_recipe_template_from_content(&yaml, None).map_err(|error| error.to_string())?;
    Ok(())
}

fn scheduler_error(error: SchedulerError) -> (StatusCode, Json<serde_json::Value>) {
    match error {
        SchedulerError::JobNotFound(_) => not_found(error),
        SchedulerError::JobIdExists(id) => conflict(serde_json::json!({
            "error": "job_id_exists",
            "jobId": id
        })),
        SchedulerError::CronParseError(message) => {
            bad(format!("Invalid cron expression: {message}"))
        }
        SchedulerError::RecipeLoadError(message) => bad(format!("Recipe load error: {message}")),
        SchedulerError::AnyhowError(error)
            if error.to_string().contains("already running")
                || error.to_string().contains("not running")
                || error.to_string().contains("Cannot ") =>
        {
            conflict(serde_json::json!({"error": error.to_string()}))
        }
        other => server_error(other),
    }
}

async fn list_projects(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    Query(query): Query<ProjectListQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entries = sources::list_sources(Some(SourceType::Project), None, false).map_err(bad)?;
    let mut projects = entries
        .iter()
        .map(project_dto)
        .collect::<Result<Vec<_>, _>>()
        .map_err(bad)?;
    if let Some(status) = query.status {
        projects.retain(|project| project.status == status);
    }
    if let Some(kind) = query.kind {
        projects.retain(|project| project.kind == kind);
    }
    if let Some(tag) = query.tag.as_deref() {
        projects.retain(|project| project.tags.iter().any(|value| value == tag));
    }
    if let Some(q) = query.q.as_deref().map(str::to_lowercase) {
        projects.retain(|project| {
            project.slug.to_lowercase().contains(&q)
                || project.title.to_lowercase().contains(&q)
                || project.description.to_lowercase().contains(&q)
                || project.path.to_lowercase().contains(&q)
        });
    }
    let mut futures = Vec::with_capacity(projects.len());
    for project in &projects {
        let server_ref = server.clone();
        let slug = project.slug.clone();
        let path = project.path.clone();
        futures.push(async move { fetch_last_activity(&server_ref, &slug, &path).await });
    }
    let last_activities = futures::future::join_all(futures).await;
    for (project, last_activity) in projects.iter_mut().zip(last_activities) {
        project.last_activity_at = last_activity;
    }
    Ok(Json(serde_json::json!({"projects": projects})))
}

async fn create_project(
    Json(req): Json<ProjectRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    validate_project_slug(&req.slug).map_err(bad)?;
    let path = ProjectRootsStore::from_config()
        .require_child_of_root(Path::new(&req.path))
        .map_err(bad)?
        .to_string_lossy()
        .into_owned();
    validate_project_metadata(&ProjectMetadata {
        working_dirs: vec![path.clone()],
        kind: req.kind.clone(),
        status: req.status.clone(),
        language: req.language.clone(),
        tags: req.tags.clone(),
        email_recipients: req.email_recipients.clone(),
    })
    .map_err(bad)?;
    let entry = sources::create_source(
        SourceType::Project,
        &req.slug,
        &req.description,
        &req.notes,
        true,
        None,
        properties(&req, path),
    )
    .map_err(bad)?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({"project": project_dto(&entry).map_err(bad)?})),
    ))
}

#[derive(Debug, Deserialize, Default)]
struct GetProjectQuery {
    #[serde(default)]
    lazy: Option<bool>,
}

async fn get_project(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<GetProjectQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let mut project = project_dto(&entry).map_err(bad)?;

    if query.lazy.unwrap_or(false) {
        attach_last_activity(&server, &mut project).await;
        return Ok(Json(serde_json::json!({
            "project": project,
            "insight": ProjectInsight::empty(),
            "recents": {
                "sessions": [],
                "jobRuns": []
            }
        })));
    }

    let activity_fut = fetch_last_activity(&server, &slug, &project.path);
    let insight_fut = inspect_project(Path::new(&project.path));
    let sessions_fut = project_sessions(&server, &slug, &project.path, 10, true);
    let jobs_fut = async {
        match job_store(&server).await {
            Ok(store) => store.runs_for_project(&slug, 10).await.unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    };

    let (last_activity, insight, sessions_res, job_runs) =
        tokio::join!(activity_fut, insight_fut, sessions_fut, jobs_fut);
    project.last_activity_at = last_activity;
    let recents_sessions = sessions_res?
        .iter()
        .map(session_summary)
        .collect::<Vec<_>>();

    Ok(Json(serde_json::json!({
        "project": project,
        "insight": insight,
        "recents": {
            "sessions": recents_sessions,
            "jobRuns": job_runs
        }
    })))
}

async fn get_project_insight(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(slug): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;

    let insight_fut = inspect_project(Path::new(&project.path));
    let sessions_fut = project_sessions(&server, &slug, &project.path, 10, true);
    let jobs_fut = async {
        match job_store(&server).await {
            Ok(store) => store.runs_for_project(&slug, 10).await.unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    };

    let (insight, sessions_res, job_runs) = tokio::join!(insight_fut, sessions_fut, jobs_fut);
    let recents_sessions = sessions_res?
        .iter()
        .map(session_summary)
        .collect::<Vec<_>>();

    Ok(Json(serde_json::json!({
        "insight": insight,
        "recents": {
            "sessions": recents_sessions,
            "jobRuns": job_runs
        }
    })))
}

async fn patch_project(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(slug): AxumPath<String>,
    Json(patch): Json<ProjectPatch>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let mut dirs: Vec<String> = entry
        .properties
        .get("workingDirs")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(bad)?
        .unwrap_or_default();
    let mut path_changed = false;
    if let Some(path) = patch.path {
        dirs = vec![ProjectRootsStore::from_config()
            .require_child_of_root(Path::new(&path))
            .map_err(bad)?
            .to_string_lossy()
            .into_owned()];
        path_changed = true;
    }
    let kind = patch
        .kind
        .or_else(|| {
            entry
                .properties
                .get("kind")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
        })
        .unwrap_or(ProjectKind::Other);
    let status = patch
        .status
        .or_else(|| {
            entry
                .properties
                .get("status")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
        })
        .unwrap_or(ProjectStatus::Active);
    let tags = patch
        .tags
        .or_else(|| {
            entry
                .properties
                .get("tags")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
        })
        .unwrap_or_default();
    let language = patch.language.or_else(|| {
        entry
            .properties
            .get("language")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
    });
    let email_recipients = patch.email_recipients.or_else(|| {
        entry
            .properties
            .get("emailRecipients")
            .or_else(|| entry.properties.get("email_recipients"))
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
    });
    validate_project_metadata(&ProjectMetadata {
        working_dirs: dirs.clone(),
        kind: kind.clone(),
        status: status.clone(),
        language: language.clone(),
        tags: tags.clone(),
        email_recipients: email_recipients.clone(),
    })
    .map_err(bad)?;
    let mut props = entry.properties.clone();
    props.insert("workingDirs".into(), serde_json::json!(dirs));
    props.insert("kind".into(), serde_json::to_value(kind).unwrap());
    props.insert("status".into(), serde_json::to_value(status).unwrap());
    props.insert("tags".into(), serde_json::to_value(tags).unwrap());
    if let Some(l) = language {
        props.insert("language".into(), serde_json::json!(l));
    }
    if let Some(t) = patch.title {
        props.insert("title".into(), serde_json::json!(t));
    }
    if let Some(recipients) = email_recipients {
        props.insert("emailRecipients".into(), serde_json::json!(recipients));
    }
    let description = patch.description.unwrap_or(entry.description);
    let content = patch.notes.unwrap_or(entry.content);
    let updated = sources::update_source_with_roots(
        SourceType::Project,
        &entry.path,
        &slug,
        &description,
        &content,
        crate::sources::UpdateSourceOptions {
            properties: Some(props),
            additional_roots: &[],
        },
    )
    .map_err(bad)?;
    if path_changed {
        super::project_harness::invalidate_project_root_cache(&slug);
        if let Some(path) = updated.properties.get("path").and_then(|v| v.as_str()) {
            require_scheduler(&server)
                .await?
                .rewrite_project_working_dir(&slug, path)
                .await
                .map_err(server_error)?;
        }
    }
    Ok(Json(
        serde_json::json!({"project": project_dto(&updated).map_err(bad)?}),
    ))
}

async fn delete_project(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(slug): AxumPath<String>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let job_ids = require_scheduler(&server)
        .await?
        .list_scheduled_jobs()
        .await
        .into_iter()
        .filter(|job| job.project_id.as_deref() == Some(slug.as_str()))
        .map(|job| job.id)
        .collect::<Vec<_>>();
    if !job_ids.is_empty() {
        return Err(conflict(serde_json::json!({
            "error": "project_has_jobs",
            "jobIds": job_ids
        })));
    }
    sources::delete_source(SourceType::Project, &entry.path).map_err(bad)?;
    super::project_harness::invalidate_project_root_cache(&slug);
    Ok(StatusCode::NO_CONTENT)
}

async fn list_project_sessions(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<LimitQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let project = project_dto(&sources::read_project(&slug).map_err(not_found)?).map_err(bad)?;
    let sessions = project_sessions(
        &server,
        &slug,
        &project.path,
        query.limit.unwrap_or(50),
        true,
    )
    .await?
    .iter()
    .map(session_summary)
    .collect::<Vec<_>>();
    Ok(Json(serde_json::json!({"sessions": sessions})))
}

async fn list_jobs(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let jobs = require_scheduler(&server)
        .await?
        .list_scheduled_jobs()
        .await
        .iter()
        .map(job_dto)
        .collect::<Vec<_>>();
    Ok(Json(serde_json::json!({"jobs": jobs})))
}

async fn list_project_jobs(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(slug): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if sources::read_project(&slug).is_err() {
        return Err(not_found(format!("Project '{slug}' not found")));
    }
    let jobs = require_scheduler(&server)
        .await?
        .list_scheduled_jobs()
        .await
        .into_iter()
        .filter(|job| job.project_id.as_deref() == Some(slug.as_str()))
        .map(|job| job_dto(&job))
        .collect::<Vec<_>>();
    Ok(Json(serde_json::json!({"jobs": jobs})))
}

async fn create_project_job(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<CreateJobRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    let project = project_dto(&sources::read_project(&slug).map_err(not_found)?).map_err(bad)?;
    validate_job_id(&req.id).map_err(bad)?;
    validate_job_recipe(&req.recipe).map_err(bad)?;
    let scheduled_recipes_dir = get_default_scheduled_recipes_dir().map_err(bad)?;
    let recipe_path = scheduled_recipes_dir.join(format!("{}.yaml", req.id));
    let yaml = req.recipe.to_yaml().map_err(bad)?;
    tokio::fs::write(&recipe_path, yaml).await.map_err(bad)?;
    let job = ScheduledJob {
        id: req.id,
        source: recipe_path.to_string_lossy().into_owned(),
        cron: req.cron,
        last_run: None,
        currently_running: false,
        paused: false,
        current_session_id: None,
        process_start_time: None,
        parameters: vec![],
        recipe_base_dir: None,
        project_id: Some(slug),
        working_dir: Some(project.path),
    };
    require_scheduler(&server)
        .await?
        .add_scheduled_job(job.clone(), false)
        .await
        .map_err(scheduler_error)?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({"job": job_dto(&job)})),
    ))
}

async fn find_job(
    server: &crate::acp::server_factory::AcpServer,
    job_id: &str,
) -> Result<ScheduledJob, (StatusCode, Json<serde_json::Value>)> {
    require_scheduler(server)
        .await?
        .list_scheduled_jobs()
        .await
        .into_iter()
        .find(|job| job.id == job_id)
        .ok_or_else(|| not_found(format!("Job '{job_id}' not found")))
}

async fn union_job_runs(
    server: &crate::acp::server_factory::AcpServer,
    job_id: &str,
    limit: usize,
) -> Result<Vec<JobRun>, (StatusCode, Json<serde_json::Value>)> {
    let mut rows = match job_store(server).await {
        Ok(store) => store
            .runs_for_job(job_id, limit as i64)
            .await
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let known_sessions = rows
        .iter()
        .filter_map(|run| run.session_id.clone())
        .collect::<std::collections::HashSet<_>>();
    if let Ok(Some(sessions)) = server.scheduler().await {
        if let Ok(schedule_sessions) = sessions.sessions(job_id, limit).await {
            for (session_id, session) in schedule_sessions {
                if known_sessions.contains(&session_id) {
                    continue;
                }
                rows.push(JobRun {
                    id: session_id.clone(),
                    job_id: job_id.to_string(),
                    project_id: session.project_id,
                    session_id: Some(session_id),
                    trigger: "cron".to_string(),
                    status: "succeeded".to_string(),
                    started_at: session.created_at.to_rfc3339(),
                    finished_at: Some(session.updated_at.to_rfc3339()),
                    error: None,
                });
            }
        }
    }
    rows.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    rows.truncate(limit);
    Ok(rows)
}

async fn get_job(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(job_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let job = find_job(&server, &job_id).await?;
    let runs = union_job_runs(&server, &job_id, 50).await?;
    Ok(Json(
        serde_json::json!({"job": job_dto(&job), "runs": runs}),
    ))
}

async fn patch_job(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(job_id): AxumPath<String>,
    Json(patch): Json<JobPatch>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let scheduler = require_scheduler(&server).await?;
    find_job(&server, &job_id).await?;
    if let Some(cron) = patch.cron {
        scheduler
            .update_schedule(&job_id, cron)
            .await
            .map_err(scheduler_error)?;
    }
    if let Some(paused) = patch.paused {
        let result = if paused {
            scheduler.pause_schedule(&job_id).await
        } else {
            scheduler.unpause_schedule(&job_id).await
        };
        result.map_err(scheduler_error)?;
    }
    if let Some(recipe) = patch.recipe {
        validate_job_recipe(&recipe).map_err(bad)?;
        scheduler
            .update_job_recipe(&job_id, recipe)
            .await
            .map_err(scheduler_error)?;
    }
    let job = find_job(&server, &job_id).await?;
    Ok(Json(serde_json::json!({"job": job_dto(&job)})))
}

async fn delete_job(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(job_id): AxumPath<String>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    require_scheduler(&server)
        .await?
        .remove_scheduled_job(&job_id, true)
        .await
        .map_err(scheduler_error)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn run_job(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(job_id): AxumPath<String>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    let result = require_scheduler(&server)
        .await?
        .start_now(&job_id)
        .await
        .map_err(scheduler_error)?;
    Ok((StatusCode::ACCEPTED, Json(serde_json::json!(result))))
}

async fn kill_job(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(job_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    require_scheduler(&server)
        .await?
        .kill_running_job(&job_id)
        .await
        .map_err(scheduler_error)?;
    Ok(Json(serde_json::json!({"message": "cancelled"})))
}

async fn list_job_runs(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(job_id): AxumPath<String>,
    Query(query): Query<LimitQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    find_job(&server, &job_id).await?;
    let runs = union_job_runs(&server, &job_id, query.limit.unwrap_or(50)).await?;
    Ok(Json(serde_json::json!({"runs": runs})))
}

async fn get_run(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(run_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let run = job_store(&server)
        .await?
        .get_run(&run_id)
        .await
        .map_err(server_error)?
        .ok_or_else(|| not_found(format!("Run '{run_id}' not found")))?;
    Ok(Json(
        serde_json::json!({"run": run, "sessionId": run.session_id}),
    ))
}

async fn list_session_messages(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(session_id): AxumPath<String>,
    Query(query): Query<LimitQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let session = session_manager(&server)
        .get_session(&session_id, true)
        .await
        .map_err(|_| not_found(format!("Session '{session_id}' not found")))?;
    let all_messages = session
        .conversation
        .map(|conversation| conversation.messages().to_vec())
        .unwrap_or_default();
    let total = all_messages.len();

    let limit = query.page_size.or(query.limit).unwrap_or(200);
    let is_paginated = query.page.is_some() || query.offset.is_some();

    let paged_slice = if is_paginated {
        let offset = if let Some(off) = query.offset {
            off
        } else if let Some(p) = query.page {
            let p = p.max(1);
            (p - 1) * limit
        } else {
            0
        };
        if offset >= total {
            Vec::new()
        } else {
            let end = (offset + limit).min(total);
            all_messages[offset..end].to_vec()
        }
    } else {
        all_messages
            .into_iter()
            .rev()
            .take(limit)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect()
    };

    let messages = paged_slice
        .into_iter()
        .map(|message| {
            let text = message
                .content
                .iter()
                .filter_map(|content| content.as_text())
                .collect::<Vec<_>>()
                .join("\n");
            let created = Utc
                .timestamp_opt(message.created, 0)
                .single()
                .unwrap_or_else(Utc::now);
            let role = match message.role {
                rmcp::model::Role::User => "user",
                rmcp::model::Role::Assistant => "assistant",
            };
            serde_json::json!({
                "role": role,
                "text": text.chars().take(4000).collect::<String>(),
                "createdAt": created.to_rfc3339()
            })
        })
        .collect::<Vec<_>>();

    let mut response = serde_json::json!({
        "messages": messages,
        "total": total,
    });

    if is_paginated {
        let total_pages = if total == 0 { 1 } else { total.div_ceil(limit) };
        let current_page = query.page.map(|p| p.max(1)).unwrap_or_else(|| {
            let off = query.offset.unwrap_or(0);
            (off / limit.max(1)) + 1
        });
        response["pagination"] = serde_json::json!({
            "page": current_page,
            "limit": limit,
            "total": total,
            "totalPages": total_pages,
        });
    }

    Ok(Json(response))
}

#[derive(Debug, Deserialize, Default)]
struct FilePathQuery {
    path: Option<String>,
}

async fn list_project_files(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<FilePathQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    let rel_path = query.path.as_deref().unwrap_or("");
    let result = super::files::list_files(Path::new(&project.path), rel_path)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn search_project_files(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<super::files::FileSearchQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    let q = query.q.as_deref().unwrap_or("");
    let limit = query.limit.unwrap_or(50);
    let result = super::files::search_files(Path::new(&project.path), q, limit)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn get_project_file_content(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<FilePathQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    let rel_path = query.path.as_deref().unwrap_or("");
    let result = super::files::read_file_content(Path::new(&project.path), rel_path)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn put_project_file_content(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::files::WriteFileRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    super::files::write_file_content(Path::new(&project.path), &req.path, &req.content)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::json!({"success": true, "path": req.path})))
}

async fn get_project_file_bytes(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<FilePathQuery>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let rel_path = query
        .path
        .as_deref()
        .filter(|p| !p.is_empty())
        .ok_or_else(|| bad("path query parameter is required"))?;
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    let (bytes, mime_type) = super::files::read_file_bytes(Path::new(&project.path), rel_path)
        .await
        .map_err(bad)?;
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime_type)
        .header(header::CONTENT_DISPOSITION, "inline")
        .body(Body::from(bytes))
        .map_err(|e| bad(e.to_string()))
}

async fn put_project_file_bytes(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<FilePathQuery>,
    body: Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let rel_path = query
        .path
        .as_deref()
        .filter(|p| !p.is_empty())
        .ok_or_else(|| bad("path query parameter is required"))?;
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    super::files::write_file_bytes(Path::new(&project.path), rel_path, &body)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::json!({"success": true, "path": rel_path})))
}

async fn create_project_file(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::files::CreateFileRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    super::files::create_entry(
        Path::new(&project.path),
        &req.path,
        &req.kind,
        req.content.as_deref(),
    )
    .await
    .map_err(bad)?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({"success": true, "path": req.path})),
    ))
}

async fn delete_project_file(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<FilePathQuery>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    let rel_path = query.path.as_deref().unwrap_or("");
    super::files::delete_entry(Path::new(&project.path), rel_path)
        .await
        .map_err(bad)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn rename_project_file(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::files::RenameFileRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    super::files::rename_entry(Path::new(&project.path), &req.old_path, &req.new_path)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::json!({
        "success": true,
        "oldPath": req.old_path,
        "newPath": req.new_path
    })))
}

async fn exec_project_terminal(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::terminal::ExecCommandRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    let result = super::terminal::execute_project_command(Path::new(&project.path), req)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn start_project_tui_session(
    AxumPath(slug): AxumPath<String>,
    Json(mut req): Json<super::terminal::StartTuiSessionRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    if req.project_slug.is_none() {
        req.project_slug = Some(slug);
    }
    let result = super::terminal::start_project_tui_session(Path::new(&project.path), req)
        .await
        .map_err(bad)?;
    Ok(Json(result))
}

async fn list_project_tui_sessions(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(&slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    let preview = query
        .get("preview")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    let sessions = super::terminal::list_project_tui_sessions(Path::new(&project.path), preview)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(sessions).map_err(bad)?))
}

async fn prompt_project_tui_session(
    AxumPath((_slug, id)): AxumPath<(String, String)>,
    Json(req): Json<super::terminal::PromptTuiSessionRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let result = super::terminal::prompt_project_tui_session(&id, req)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn keys_project_tui_session(
    AxumPath((_slug, id)): AxumPath<(String, String)>,
    Json(req): Json<super::terminal::KeysTuiSessionRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    super::terminal::keys_project_tui_session(&id, req)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::json!({ "success": true })))
}

async fn read_project_tui_session(
    AxumPath((_slug, id)): AxumPath<(String, String)>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let scrollback = query.get("scrollback").and_then(|s| s.parse::<i32>().ok());
    let ansi = query
        .get("ansi")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    let result = super::terminal::read_project_tui_session(&id, scrollback, ansi)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn stop_project_tui_session(
    AxumPath((_slug, id)): AxumPath<(String, String)>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    super::terminal::stop_project_tui_session(&id)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::json!({ "success": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwitchProjectTuiSessionModelRequest {
    model: String,
}

async fn switch_project_tui_session_model(
    AxumPath((slug, id)): AxumPath<(String, String)>,
    Json(req): Json<SwitchProjectTuiSessionModelRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let project_path = project_dir(&slug)?;
    let target_model = req.model.trim();
    if target_model.is_empty() {
        return Err(bad("Model name cannot be empty"));
    }

    let service = super::tui_management::TuiManagementService::global().await;
    let rec_opt = service.get_session_record(&id).await.map_err(bad)?;
    let rec = rec_opt.ok_or_else(|| not_found(format!("Session '{id}' not found")))?;

    if let Some(ref project_id) = rec.created_by_project_id {
        if project_id != &slug {
            return Err(bad(format!(
                "Session '{id}' does not belong to project '{slug}'"
            )));
        }
    } else {
        let rec_cwd = Path::new(&rec.cwd);
        let canonical_project = project_path
            .canonicalize()
            .unwrap_or_else(|_| project_path.clone());
        let canonical_cwd = rec_cwd
            .canonicalize()
            .unwrap_or_else(|_| rec_cwd.to_path_buf());
        if !canonical_cwd.starts_with(&canonical_project) && canonical_cwd != canonical_project {
            return Err(bad(format!(
                "Session '{id}' does not belong to project '{slug}'"
            )));
        }
    }

    let current_active =
        if let Ok(handle) = service.session_manager.get_session(&rec.session_name).await {
            handle.active_model().await
        } else {
            rec.active_model.clone().or_else(|| rec.model.clone())
        };

    match service.switch_session_model(&id, target_model).await {
        Ok((updated_rec, active_model)) => {
            let mut record_val = serde_json::to_value(&updated_rec).unwrap_or_default();
            if let Some(obj) = record_val.as_object_mut() {
                obj.insert("activeModel".to_string(), serde_json::json!(active_model));
                obj.insert("currentModel".to_string(), serde_json::json!(active_model));
            }
            Ok(Json(serde_json::json!({
                "success": true,
                "activeModel": active_model,
                "session": record_val,
                "message": format!("Switched model to {active_model}"),
            })))
        }
        Err(e) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "success": false,
                "error": e.to_string(),
                "message": e.to_string(),
                "activeModel": current_active,
            })),
        )),
    }
}

fn project_dir(slug: &str) -> Result<PathBuf, (StatusCode, Json<serde_json::Value>)> {
    let entry = sources::read_project(slug).map_err(not_found)?;
    let project = project_dto(&entry).map_err(bad)?;
    Ok(PathBuf::from(project.path))
}

async fn resolve_project_repo(
    slug: &str,
    project_path: &Path,
    target: Option<&str>,
) -> Result<PathBuf, (StatusCode, Json<serde_json::Value>)> {
    match target {
        Some(rel) if !rel.trim().is_empty() && rel.trim() != "." => {
            let trimmed = rel.trim();
            if let Some(custom_path) = super::project_git_repos::ProjectGitReposStore::from_config()
                .resolve(slug, project_path, trimmed)
            {
                if !super::git::is_actual_repo_root(&custom_path).await {
                    return Err(bad(format!("Path is not a git repository root: {trimmed}")));
                }
                return Ok(custom_path);
            }
            super::git::resolve_discovered_repo(project_path, trimmed)
                .await
                .map_err(bad)
        }
        _ => Ok(project_path.to_path_buf()),
    }
}

async fn git_status(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<super::git::GitStatusQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let target = query.repo.as_deref().or(query.path.as_deref());
    let repo_path = resolve_project_repo(&slug, &path, target).await?;
    let result = super::git::status(&repo_path).await.map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_repositories(
    AxumPath(slug): AxumPath<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let custom_repos = super::project_git_repos::ProjectGitReposStore::from_config()
        .list(&slug)
        .map_err(bad)?;
    let result = super::git::discover_repositories_with_custom(&path, &custom_repos)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddGitRepositoryRequest {
    path: String,
    #[serde(default)]
    allow_untrusted_path: bool,
}

#[derive(Debug, Deserialize)]
struct RemoveGitRepositoryQuery {
    path: String,
}

async fn add_git_repository(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<AddGitRepositoryRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let project_path = project_dir(&slug)?;
    let canonical = super::project_git_repos::ProjectGitReposStore::validate_candidate_path(
        &project_path,
        &req.path,
        req.allow_untrusted_path,
    )
    .map_err(bad)?;

    if !super::git::is_actual_repo_root(&canonical).await {
        return Err(bad(format!(
            "Path is not a git repository root: {}",
            req.path.trim()
        )));
    }

    let store = super::project_git_repos::ProjectGitReposStore::from_config();
    store.add_validated(&slug, &canonical).map_err(bad)?;

    let custom_repos = store.list(&slug).map_err(bad)?;
    let discovered = super::git::discover_repositories_with_custom(&project_path, &custom_repos)
        .await
        .map_err(bad)?;

    let entry = discovered
        .repositories
        .into_iter()
        .find(|repo| {
            let repo_fs_path = if repo.path == "." {
                project_path.clone()
            } else if Path::new(&repo.path).is_absolute() {
                PathBuf::from(&repo.path)
            } else {
                project_path.join(&repo.path)
            };
            repo_fs_path
                .canonicalize()
                .map(|c| c == canonical)
                .unwrap_or(false)
        })
        .ok_or_else(|| bad("Added repository could not be loaded"))?;

    Ok(Json(serde_json::json!({ "repository": entry })))
}

async fn remove_git_repository(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<RemoveGitRepositoryQuery>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let project_path = project_dir(&slug)?;
    super::project_git_repos::ProjectGitReposStore::from_config()
        .remove(&slug, &project_path, &query.path)
        .map_err(bad)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn git_repository_action(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::git::GitRepositoryActionRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let repo_path = resolve_project_repo(&slug, &path, Some(&req.path)).await?;
    let result = super::git::repository_action_in_dir(&repo_path, req)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_log(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<super::git::GitLogQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let target = query.path.as_deref().or(query.repo.as_deref());
    let repo_path = resolve_project_repo(&slug, &path, target).await?;
    let result = super::git::log(&repo_path, query.limit)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_diff(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<super::git::GitDiffQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let target = query.repo.as_deref().or(query.repo_path.as_deref());
    let repo_path = resolve_project_repo(&slug, &path, target).await?;
    let rel = query.path.as_deref().unwrap_or("");
    let result = super::git::diff(&repo_path, rel, query.staged.unwrap_or(false))
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_show(
    AxumPath(slug): AxumPath<String>,
    Query(query): Query<super::git::GitShowQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let target = query.path.as_deref().or(query.repo.as_deref());
    let repo_path = resolve_project_repo(&slug, &path, target).await?;
    let result = super::git::show(&repo_path, &query.sha)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_stage(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::git::GitPathsRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let repo_path = resolve_project_repo(&slug, &path, req.repo.as_deref()).await?;
    let result = super::git::stage(&repo_path, &req.paths)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_unstage(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::git::GitPathsRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let repo_path = resolve_project_repo(&slug, &path, req.repo.as_deref()).await?;
    let result = super::git::unstage(&repo_path, &req.paths)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_discard(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::git::GitPathsRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let repo_path = resolve_project_repo(&slug, &path, req.repo.as_deref()).await?;
    let result = super::git::discard(&repo_path, &req.paths)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_commit(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::git::GitCommitRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let repo_path = resolve_project_repo(&slug, &path, req.repo.as_deref()).await?;
    let result = super::git::commit(&repo_path, &req.message, &req.paths)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

async fn git_commit_message(
    AxumPath(slug): AxumPath<String>,
    Json(req): Json<super::git::GitCommitMessageRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = project_dir(&slug)?;
    let repo_path = resolve_project_repo(&slug, &path, req.repo.as_deref()).await?;
    let result = super::git::suggest_commit_message(&repo_path, &req.paths)
        .await
        .map_err(bad)?;
    Ok(Json(serde_json::to_value(result).map_err(bad)?))
}

fn project_root_json(root: &super::project_roots::ProjectRoot) -> serde_json::Value {
    serde_json::json!({
        "path": root.path.to_string_lossy(),
        "name": root.name,
        "available": root.available,
    })
}

fn project_directory_json(directory: &super::project_roots::ProjectDirectory) -> serde_json::Value {
    serde_json::json!({
        "path": directory.path.to_string_lossy(),
        "name": directory.name,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddProjectRootRequest {
    path: String,
    #[serde(default)]
    allow_untrusted_path: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateProjectDirectoryRequest {
    root: String,
    name: String,
}

#[derive(Debug, Deserialize)]
struct RootPathQuery {
    path: String,
}

#[derive(Debug, Deserialize)]
struct RootDirectoryQuery {
    root: String,
}

async fn list_project_roots(
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let roots = ProjectRootsStore::from_config().list().map_err(bad)?;
    Ok(Json(serde_json::json!({
        "roots": roots.iter().map(project_root_json).collect::<Vec<_>>()
    })))
}

async fn add_project_root(
    Json(req): Json<AddProjectRootRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let path = req.path.trim();
    if path.is_empty() {
        return Err(bad("enter an absolute directory path"));
    }
    let root = ProjectRootsStore::from_config()
        .add(Path::new(path), req.allow_untrusted_path)
        .map_err(bad)?;
    Ok(Json(
        serde_json::json!({ "root": project_root_json(&root) }),
    ))
}

async fn remove_project_root(
    Query(query): Query<RootPathQuery>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let path = query.path.trim();
    if path.is_empty() {
        return Err(bad("enter the project root to remove"));
    }
    ProjectRootsStore::from_config()
        .remove(Path::new(path))
        .map_err(bad)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_project_root_directories(
    Query(query): Query<RootDirectoryQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let root = query.root.trim();
    if root.is_empty() {
        return Err(bad("choose a project root"));
    }
    let listing = ProjectRootsStore::from_config()
        .list_directories(Path::new(root))
        .map_err(bad)?;
    Ok(Json(serde_json::json!({
        "root": listing.root.to_string_lossy(),
        "directories": listing.directories.iter().map(project_directory_json).collect::<Vec<_>>(),
        "truncated": listing.truncated,
    })))
}

async fn create_project_root_directory(
    Json(req): Json<CreateProjectDirectoryRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let root = req.root.trim();
    let name = req.name.trim();
    if root.is_empty() {
        return Err(bad("choose a project root"));
    }
    if name.is_empty() {
        return Err(bad("enter a folder name"));
    }
    let created = ProjectRootsStore::from_config()
        .create_directory(Path::new(root), name)
        .map_err(bad)?;
    Ok(Json(serde_json::json!({
        "directory": project_directory_json(&created.directory),
        "created": created.created,
    })))
}

fn config_error(error: AppConfigError) -> (StatusCode, Json<serde_json::Value>) {
    match error {
        AppConfigError::Invalid(message) => bad(message),
        AppConfigError::Storage(message) => server_error(message),
    }
}

#[derive(Debug, Deserialize)]
struct UpsertAppConfigRequest {
    key: String,
    value: serde_json::Value,
}

#[derive(Debug, Deserialize)]
struct ConfigKeyQuery {
    key: String,
}

async fn get_app_config(
) -> Result<Json<app_config::AppConfigDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::read_document(crate::config::Config::global())
        .map(Json)
        .map_err(config_error)
}

async fn upsert_app_config(
    Json(req): Json<UpsertAppConfigRequest>,
) -> Result<Json<app_config::AppConfigDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::upsert_entry(crate::config::Config::global(), &req.key, req.value)
        .map(Json)
        .map_err(config_error)
}

async fn remove_app_config(
    Query(query): Query<ConfigKeyQuery>,
) -> Result<Json<app_config::AppConfigDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::remove_entry(crate::config::Config::global(), &query.key)
        .map(Json)
        .map_err(config_error)
}

async fn update_harness_config(
    Json(update): Json<app_config::HarnessSettingsUpdate>,
) -> Result<Json<app_config::AppConfigDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::update_harness(crate::config::Config::global(), update)
        .map(Json)
        .map_err(config_error)
}

async fn update_judge_config(
    Json(update): Json<app_config::JudgeSettingsUpdate>,
) -> Result<Json<app_config::AppConfigDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::update_judge(crate::config::Config::global(), update)
        .map(Json)
        .map_err(config_error)
}

async fn remove_judge_config(
) -> Result<Json<app_config::AppConfigDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::remove_judge(crate::config::Config::global())
        .map(Json)
        .map_err(config_error)
}

async fn get_providers_config(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
) -> Result<Json<app_config::ProvidersConfigResponse>, (StatusCode, Json<serde_json::Value>)> {
    let inventory = match server.provider_inventory().await {
        Ok(inv) => Some(Arc::clone(inv)),
        Err(_) => None,
    };
    app_config::get_providers_config(crate::config::Config::global(), inventory.as_deref())
        .await
        .map(Json)
        .map_err(config_error)
}

async fn update_providers_config(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    Json(raw_body): Json<serde_json::Value>,
) -> Result<Json<app_config::ProvidersConfigResponse>, (StatusCode, Json<serde_json::Value>)> {
    let inventory = match server.provider_inventory().await {
        Ok(inv) => Some(Arc::clone(inv)),
        Err(_) => None,
    };
    app_config::update_providers_config(
        crate::config::Config::global(),
        raw_body,
        inventory.as_deref(),
    )
    .await
    .map(Json)
    .map_err(config_error)
}

fn http_provider_factory() -> crate::acp::server::AcpProviderFactory {
    Arc::new(
        |provider_name, extensions, working_dir, use_default_model| {
            Box::pin(async move {
                if use_default_model {
                    crate::providers::create_with_default_model(&provider_name, extensions).await
                } else {
                    match working_dir {
                        Some(working_dir) => {
                            crate::providers::create_with_working_dir(
                                &provider_name,
                                extensions,
                                working_dir,
                            )
                            .await
                        }
                        None => crate::providers::create(&provider_name, extensions).await,
                    }
                }
            })
        },
    )
}

async fn refresh_provider_models(
    State(server): State<Arc<crate::acp::server_factory::AcpServer>>,
    AxumPath(provider_id): AxumPath<String>,
) -> Result<(StatusCode, Json<app_config::RefreshPlanDto>), (StatusCode, Json<serde_json::Value>)> {
    let inventory = server.provider_inventory().await.map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error.to_string() })),
        )
    })?;
    let plan = inventory
        .plan_refresh(&[provider_id])
        .await
        .map_err(|error| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error.to_string() })),
            )
        })?;
    inventory.spawn_refresh_jobs(&plan, http_provider_factory());
    let dto = app_config::RefreshPlanDto {
        started: plan.started,
        skipped: plan
            .skipped
            .into_iter()
            .map(|entry| app_config::RefreshSkipDto {
                provider_id: entry.provider_id,
                reason: match entry.reason {
                    crate::providers::inventory::RefreshSkipReason::UnknownProvider => {
                        "unknownProvider".to_string()
                    }
                    crate::providers::inventory::RefreshSkipReason::NotConfigured => {
                        "notConfigured".to_string()
                    }
                    crate::providers::inventory::RefreshSkipReason::DoesNotSupportRefresh => {
                        "doesNotSupportRefresh".to_string()
                    }
                    crate::providers::inventory::RefreshSkipReason::AlreadyRefreshing => {
                        "alreadyRefreshing".to_string()
                    }
                },
            })
            .collect(),
    };
    Ok((StatusCode::ACCEPTED, Json(dto)))
}

async fn get_proxies_config(
) -> Result<Json<app_config::ProxiesConfigResponse>, (StatusCode, Json<serde_json::Value>)> {
    app_config::get_proxies_config(crate::config::Config::global())
        .map(Json)
        .map_err(config_error)
}

async fn update_proxies_config(
    Json(raw_body): Json<serde_json::Value>,
) -> Result<Json<app_config::ProxiesConfigResponse>, (StatusCode, Json<serde_json::Value>)> {
    app_config::update_proxies_config(crate::config::Config::global(), raw_body)
        .map(Json)
        .map_err(config_error)
}

async fn get_tui_agent_proxies(
) -> Result<Json<app_config::TuiAgentProxyDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::read_tui_agent_proxies(crate::config::Config::global())
        .map(Json)
        .map_err(config_error)
}

async fn update_tui_agent_proxies(
    Json(update): Json<app_config::TuiAgentProxyUpdate>,
) -> Result<Json<app_config::TuiAgentProxyDocument>, (StatusCode, Json<serde_json::Value>)> {
    app_config::update_tui_agent_proxies(crate::config::Config::global(), update)
        .map(Json)
        .map_err(config_error)
}

async fn get_quota_router_status() -> Json<app_config::QuotaRouterStatusResponse> {
    Json(app_config::get_quota_router_status(crate::config::Config::global(), None).await)
}

async fn refresh_quota_router_status() -> Json<app_config::QuotaRouterStatusResponse> {
    Json(app_config::refresh_quota_router_status(crate::config::Config::global()).await)
}

pub fn routes(server: Arc<crate::acp::server_factory::AcpServer>) -> Router {
    let tui_data_dir = server.data_dir().to_path_buf();
    tokio::spawn(async move {
        let db_path = tui_data_dir.join("control.db");
        if let Err(error) = super::tui_management::TuiManagementService::init_global(db_path).await
        {
            tracing::error!(%error, "Failed to initialize TuiManagementService");
        }
    });
    tokio::spawn(async {
        match super::task_scheduler::global().await {
            Ok(scheduler) => {
                if let Err(error) = scheduler.reload_all().await {
                    tracing::error!(%error, "Failed to load scheduled project tasks");
                }
            }
            Err(error) => {
                tracing::error!(%error, "Failed to start project task scheduler");
            }
        }
    });
    Router::new()
        .route("/api/v1/network/status", get(super::network::status))
        .route(
            "/api/v1/config",
            get(get_app_config)
                .put(upsert_app_config)
                .delete(remove_app_config),
        )
        .route(
            "/api/v1/config/providers",
            get(get_providers_config).put(update_providers_config),
        )
        .route(
            "/api/v1/config/providers/{provider_id}/models/refresh",
            post(refresh_provider_models),
        )
        .route(
            "/api/v1/config/proxies",
            get(get_proxies_config).put(update_proxies_config),
        )
        .route(
            "/api/v1/config/tui-sessions",
            get(get_tui_agent_proxies).put(update_tui_agent_proxies),
        )
        .route("/api/v1/config/harness", put(update_harness_config))
        .route(
            "/api/v1/config/judge",
            put(update_judge_config).delete(remove_judge_config),
        )
        .route(
            "/api/v1/config/quota-router/status",
            get(get_quota_router_status),
        )
        .route(
            "/api/v1/config/quota-router/refresh",
            post(refresh_quota_router_status),
        )
        .route(
            "/api/v1/project-roots",
            get(list_project_roots)
                .post(add_project_root)
                .delete(remove_project_root),
        )
        .route(
            "/api/v1/project-roots/directories",
            get(list_project_root_directories).post(create_project_root_directory),
        )
        .route("/api/v1/projects", get(list_projects).post(create_project))
        .route(
            "/api/v1/projects/{slug}",
            get(get_project).patch(patch_project).delete(delete_project),
        )
        .route("/api/v1/projects/{slug}/insight", get(get_project_insight))
        .route(
            "/api/v1/projects/{slug}/sessions",
            get(list_project_sessions),
        )
        .route(
            "/api/v1/projects/{slug}/jobs",
            get(list_project_jobs).post(create_project_job),
        )
        .route(
            "/api/v1/projects/{slug}/files",
            get(list_project_files).delete(delete_project_file),
        )
        .route(
            "/api/v1/projects/{slug}/files/search",
            get(search_project_files),
        )
        .route(
            "/api/v1/projects/{slug}/files/content",
            get(get_project_file_content).put(put_project_file_content),
        )
        .route(
            "/api/v1/projects/{slug}/files/bytes",
            get(get_project_file_bytes)
                .put(put_project_file_bytes)
                .layer(DefaultBodyLimit::max(super::files::MAX_FILE_SIZE_BYTES)),
        )
        .route(
            "/api/v1/projects/{slug}/files/create",
            post(create_project_file),
        )
        .route(
            "/api/v1/projects/{slug}/files/rename",
            post(rename_project_file),
        )
        .route(
            "/api/v1/projects/{slug}/terminal/exec",
            post(exec_project_terminal),
        )
        .route(
            "/api/v1/projects/{slug}/tui-sessions",
            get(list_project_tui_sessions).post(start_project_tui_session),
        )
        .route(
            "/api/v1/projects/{slug}/tui-sessions/{id}",
            get(read_project_tui_session).delete(stop_project_tui_session),
        )
        .route(
            "/api/v1/projects/{slug}/tui-sessions/{id}/prompt",
            post(prompt_project_tui_session),
        )
        .route(
            "/api/v1/projects/{slug}/tui-sessions/{id}/keys",
            post(keys_project_tui_session),
        )
        .route(
            "/api/v1/projects/{slug}/tui-sessions/{id}/model",
            post(switch_project_tui_session_model),
        )
        .route("/api/v1/projects/{slug}/git/status", get(git_status))
        .route(
            "/api/v1/projects/{slug}/git/repositories",
            get(git_repositories)
                .post(add_git_repository)
                .delete(remove_git_repository),
        )
        .route(
            "/api/v1/projects/{slug}/git/repositories/action",
            post(git_repository_action),
        )
        .route("/api/v1/projects/{slug}/git/log", get(git_log))
        .route("/api/v1/projects/{slug}/git/diff", get(git_diff))
        .route("/api/v1/projects/{slug}/git/show", get(git_show))
        .route("/api/v1/projects/{slug}/git/stage", post(git_stage))
        .route("/api/v1/projects/{slug}/git/unstage", post(git_unstage))
        .route("/api/v1/projects/{slug}/git/discard", post(git_discard))
        .route("/api/v1/projects/{slug}/git/commit", post(git_commit))
        .route(
            "/api/v1/projects/{slug}/git/commit-message",
            post(git_commit_message),
        )
        .route(
            "/api/v1/projects/{slug}/harness/overview",
            get(super::project_harness::get_project_harness_overview),
        )
        .route(
            "/api/v1/projects/{slug}/harness/config",
            get(super::project_harness::get_project_harness_config)
                .put(super::project_harness::update_project_harness_config),
        )
        .route(
            "/api/v1/projects/{slug}/providers",
            get(super::project_harness::get_project_providers_config)
                .put(super::project_harness::update_project_providers_config),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks",
            get(super::project_harness::list_project_tasks)
                .post(super::project_harness::create_project_task),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks/estimate",
            post(super::project_harness::estimate_project_task),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks/draft",
            post(super::project_harness::draft_project_task),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks/{task_id}",
            get(super::project_harness::get_project_task)
                .put(super::project_harness::update_project_task)
                .delete(super::project_harness::delete_project_task),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks/{task_id}/run",
            post(super::project_harness::run_project_task),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks/{task_id}/stop",
            post(super::project_harness::stop_project_task),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks/{task_id}/kill",
            post(super::project_harness::stop_project_task),
        )
        .route(
            "/api/v1/projects/{slug}/harness/tasks/{task_id}/schedule",
            patch(super::project_harness::patch_project_task_schedule),
        )
        .route(
            "/api/v1/projects/{slug}/harness/eval",
            post(super::project_harness::eval_project_tasks),
        )
        .route(
            "/api/v1/projects/{slug}/harness/reports",
            get(super::project_harness::list_project_reports),
        )
        .route(
            "/api/v1/projects/{slug}/harness/reports/{report_id}",
            get(super::project_harness::get_project_report),
        )
        .route(
            "/api/v1/projects/{slug}/harness/cassettes",
            get(super::project_harness::list_project_cassettes),
        )
        .route(
            "/api/v1/projects/{slug}/harness/events",
            get(super::project_harness::stream_project_harness_events),
        )
        .route(
            "/api/v1/projects/{slug}/harness/jobs",
            get(super::project_harness::list_project_active_jobs),
        )
        .route(
            "/api/v1/projects/{slug}/harness/jobs/{job_id}",
            get(super::project_harness::inspect_project_harness_job),
        )
        .route(
            "/api/v1/projects/{slug}/harness/jobs/{job_id}/stream",
            get(super::project_harness::stream_harness_job_live),
        )
        .route(
            "/api/v1/projects/{slug}/harness/jobs/{job_id}/stop",
            post(super::project_harness::stop_project_harness_job),
        )
        .route(
            "/api/v1/projects/{slug}/harness/jobs/{job_id}/kill",
            post(super::project_harness::stop_project_harness_job),
        )
        .route(
            "/api/v1/projects/{slug}/harness/history",
            get(super::project_harness::list_project_history),
        )
        .route(
            "/api/v1/projects/{slug}/harness/history/{run_id}",
            get(super::project_harness::get_project_history_detail),
        )
        .route("/api/v1/jobs", get(list_jobs))
        .route(
            "/api/v1/jobs/{job_id}",
            get(get_job).patch(patch_job).delete(delete_job),
        )
        .route("/api/v1/jobs/{job_id}/run", post(run_job))
        .route("/api/v1/jobs/{job_id}/kill", post(kill_job))
        .route("/api/v1/jobs/{job_id}/runs", get(list_job_runs))
        .route("/api/v1/runs/{run_id}", get(get_run))
        .route(
            "/api/v1/sessions/{session_id}/messages",
            get(list_session_messages),
        )
        .route(
            "/api/v1/harness/jobs",
            get(super::harness::list_active_harness_jobs),
        )
        .route(
            "/api/v1/harness/jobs/{job_id}",
            get(super::harness::inspect_harness_job),
        )
        .route(
            "/api/v1/harness/jobs/{job_id}/stop",
            post(super::harness::stop_active_harness_job),
        )
        .route(
            "/api/v1/harness/jobs/{job_id}/kill",
            post(super::harness::stop_active_harness_job),
        )
        .route(
            "/api/v1/harness/history",
            get(super::harness::list_harness_history),
        )
        .route(
            "/api/v1/harness/history/{run_id}",
            get(super::harness::get_harness_history_detail),
        )
        .route(
            "/api/v1/harness/overview",
            get(super::harness::get_harness_overview),
        )
        .route(
            "/api/v1/harness/memory-log",
            get(super::memory_log::get_memory_log),
        )
        .route(
            "/api/v1/harness/reports",
            get(super::harness::list_harness_reports),
        )
        .route(
            "/api/v1/harness/reports/{report_id}",
            get(super::harness::get_harness_report),
        )
        .route(
            "/api/v1/harness/cassettes",
            get(super::harness::list_harness_cassettes),
        )
        .route(
            "/api/v1/harness/cassettes/{cassette_name}",
            get(super::harness::get_harness_cassette),
        )
        .route(
            "/api/v1/harness/eval",
            post(super::harness::run_harness_eval),
        )
        .route(
            "/api/v1/harness/run",
            post(super::harness::run_harness_task),
        )
        .route(
            "/api/v1/harness/replay",
            post(super::harness::run_harness_replay),
        )
        .merge(super::tui_management::tui_management_router())
        .with_state(server)
}

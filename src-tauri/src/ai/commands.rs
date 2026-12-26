use crate::ai::agy_acp::{
    fallback_agy_models, list_agy_models_live, resolve_agy_binary, run_agy_turn_with_images,
    AgyPolicy,
};
use crate::ai::chat::{
    create_chat_session, extract_chat_citations, insert_chat_message, list_chat_messages,
    list_chat_sessions, load_chat_session, materialize_chat_attachments,
    prepare_chat_turn_workspace, read_chat_attachment_data_url, update_chat_session_runtime,
};
use crate::ai::codex_app::{
    list_codex_models_live, resolve_codex_binary, run_codex_turn_with_images, CodexPolicy,
};
use crate::ai::dispatch::{cancel_summary_dispatch, start_summary_dispatch};
use crate::ai::redact::redact_secrets;
use crate::ai::regenerate::{
    cancel_summary_item_regenerate, load_summary_dispatch_prefs, load_summary_rewrite_prefs,
    regenerate_summary_item, save_summary_dispatch_prefs, save_summary_rewrite_prefs,
    update_single_summary_item_in_db, update_summary_item_body_in_db,
};
use crate::ai::watcher::{load_watch_dir_config, save_watch_dir_config, start_watch_dir};
use crate::ai::web_zip::import_web_zip_file;
use crate::ai::workspace::list_summary_tasks;
use crate::ai::AiRuntimeState;
use crate::contracts::{
    AiModelOption, AiProvidersStatus, ChatAttachmentInput, ChatDeltaEvent, ChatMessage, ChatSession,
    DispatchStartResult, ImportSummaryReport, RegenerateSummaryItemResult, SummaryCitation,
    SummaryDispatchPrefs, SummaryItem, SummaryRewritePrefs, SummaryTask, WatchDirConfig,
};
use crate::db::DbState;
use rusqlite::{params, OptionalExtension};
use std::path::Path;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::watch;

const MODEL_CACHE_TTL: Duration = Duration::from_secs(15 * 60);

fn model_cache_setting_key(provider: &str) -> String {
    format!("ai_models_cache:{provider}")
}

pub fn load_persisted_models(
    conn: &rusqlite::Connection,
    provider: &str,
) -> Vec<AiModelOption> {
    let key = model_cache_setting_key(provider);
    let stored: Option<(String, String)> = conn
        .query_row(
            "SELECT value_json, updated_at FROM app_settings WHERE key = ?1",
            params![key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .ok()
        .flatten();
    let Some((json, updated_at)) = stored else {
        return Vec::new();
    };
    // A direct note rewrite can run before the picker has ever been opened.
    if provider == "codex" {
        let age = chrono::DateTime::parse_from_rfc3339(&updated_at)
            .ok()
            .and_then(|ts| (chrono::Utc::now() - ts.to_utc()).to_std().ok());
        if !age.is_some_and(|elapsed| elapsed < MODEL_CACHE_TTL) {
            return Vec::new();
        }
    }
    serde_json::from_str::<Vec<AiModelOption>>(&json)
        .map(|list| {
            list.into_iter()
                .filter(|m| !m.id.trim().is_empty() && !m.display_name.trim().is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub fn save_persisted_models(
    conn: &rusqlite::Connection,
    provider: &str,
    models: &[AiModelOption],
) {
    if models.is_empty() {
        return;
    }
    let key = model_cache_setting_key(provider);
    let Ok(json) = serde_json::to_string(models) else {
        return;
    };
    let now = chrono::Utc::now().to_rfc3339();
    let _ = conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![key, json, now],
    );
}

#[tauri::command]
pub fn summary_tasks_list(
    state: State<'_, DbState>,
    book_id: String,
) -> Result<Vec<SummaryTask>, String> {
    let conn = state.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    list_summary_tasks(&conn, &book_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn summary_dispatch_start(
    app: AppHandle,
    db: State<'_, DbState>,
    ai: State<'_, AiRuntimeState>,
    book_id: String,
    chapter_ids: Vec<String>,
    channel: String,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
    regenerate: Option<bool>,
    resume_task_id: Option<String>,
) -> Result<DispatchStartResult, String> {
    start_summary_dispatch(
        app,
        &db,
        &ai,
        book_id,
        chapter_ids,
        channel,
        model_id,
        reasoning_effort,
        regenerate,
        resume_task_id,
    )
    .await
}

#[tauri::command]
pub async fn summary_dispatch_cancel(
    app: AppHandle,
    db: State<'_, DbState>,
    ai: State<'_, AiRuntimeState>,
    book_id: String,
    task_id: String,
) -> Result<(), String> {
    let res = cancel_summary_dispatch(&db, &ai, &book_id, &task_id);
    crate::tray::refresh_tray_status(&app);
    res
}

#[tauri::command]
pub fn summary_import_web_zip(
    app: AppHandle,
    db: State<'_, DbState>,
    book_id: String,
    task_id: String,
    zip_path: String,
) -> Result<ImportSummaryReport, String> {
    let _ = &app;
    let mut conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    import_web_zip_file(
        &mut conn,
        &db.data_dir,
        &book_id,
        &task_id,
        Path::new(&zip_path),
    )
}

#[tauri::command]
pub fn summary_get_watch_dir(db: State<'_, DbState>) -> Result<WatchDirConfig, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    Ok(load_watch_dir_config(&conn))
}

#[tauri::command]
pub fn summary_set_watch_dir(
    app: AppHandle,
    db: State<'_, DbState>,
    ai: State<'_, AiRuntimeState>,
    dir_path: String,
    enabled: bool,
) -> Result<(), String> {
    let trimmed = dir_path.trim().to_string();
    if enabled && (trimmed.is_empty() || !Path::new(&trimmed).is_dir()) {
        return Err(format!("所选监听目录不存在：{trimmed}"));
    }

    let cfg = WatchDirConfig {
        dir_path: trimmed.clone(),
        enabled,
    };
    {
        let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
        save_watch_dir_config(&conn, &cfg)?;
    }

    let mut guard = ai
        .watcher
        .lock()
        .map_err(|_| "监听器锁异常".to_string())?;
    // Stop existing watcher before reconfiguring
    *guard = None;

    if enabled && !trimmed.is_empty() {
        let handle = start_watch_dir(app, db.data_dir.clone(), &trimmed)?;
        *guard = Some(handle);
    }

    Ok(())
}

#[tauri::command]
pub fn summary_get_dispatch_prefs(db: State<'_, DbState>) -> Result<SummaryDispatchPrefs, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    Ok(load_summary_dispatch_prefs(&conn))
}

#[tauri::command]
pub fn summary_set_dispatch_prefs(
    db: State<'_, DbState>,
    channel: Option<String>,
    provider: Option<String>,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
) -> Result<SummaryDispatchPrefs, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    save_summary_dispatch_prefs(
        &conn,
        channel.as_deref(),
        provider.as_deref(),
        model_id.as_deref(),
        reasoning_effort.as_deref(),
    )
}

#[tauri::command]
pub fn summary_get_rewrite_prefs(db: State<'_, DbState>) -> Result<SummaryRewritePrefs, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    Ok(load_summary_rewrite_prefs(&conn))
}

#[tauri::command]
pub fn summary_set_rewrite_prefs(
    db: State<'_, DbState>,
    provider: Option<String>,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
) -> Result<SummaryRewritePrefs, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    save_summary_rewrite_prefs(
        &conn,
        provider.as_deref(),
        model_id.as_deref(),
        reasoning_effort.as_deref(),
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn summary_item_regenerate(
    db: State<'_, DbState>,
    ai: State<'_, AiRuntimeState>,
    book_id: String,
    chapter_id: String,
    item_id: String,
    instruction: Option<String>,
    provider: Option<String>,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
) -> Result<RegenerateSummaryItemResult, String> {
    regenerate_summary_item(
        &db,
        &ai,
        book_id,
        chapter_id,
        item_id,
        instruction,
        provider,
        model_id,
        reasoning_effort,
    )
    .await
}

#[tauri::command]
pub async fn summary_item_regenerate_cancel(
    ai: State<'_, AiRuntimeState>,
    book_id: String,
    chapter_id: String,
    item_id: String,
) -> Result<(), String> {
    cancel_summary_item_regenerate(&ai, &book_id, &chapter_id, &item_id);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn summary_item_restore(
    db: State<'_, DbState>,
    book_id: String,
    chapter_id: String,
    item_id: String,
    title: String,
    topic_label: String,
    body: String,
    source_ids: Vec<String>,
    related_item_ids: Vec<String>,
    citations: Vec<SummaryCitation>,
) -> Result<SummaryItem, String> {
    let mut conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    update_single_summary_item_in_db(
        &mut conn,
        &book_id,
        &chapter_id,
        &item_id,
        &title,
        &topic_label,
        &body,
        &source_ids,
        &related_item_ids,
        &citations,
    )
}

#[tauri::command]
pub fn summary_item_update_body(
    db: State<'_, DbState>,
    book_id: String,
    chapter_id: String,
    item_id: String,
    body: String,
) -> Result<SummaryItem, String> {
    let mut conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    update_summary_item_body_in_db(&mut conn, &book_id, &chapter_id, &item_id, &body)
}

#[tauri::command]
pub fn system_reveal_path(app: AppHandle, path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".into());
    }
    let p = Path::new(trimmed);
    if !p.exists() {
        return Err(format!("目标路径不存在：{trimmed}"));
    }
    app.opener()
        .reveal_item_in_dir(p)
        .map_err(|e| format!("无法在文件管理器中定位路径: {e}"))
}

#[tauri::command]
pub fn ai_providers_status() -> Result<AiProvidersStatus, String> {
    let (antigravity_ready, antigravity_detail) = match resolve_agy_binary() {
        Some(path) => (
            true,
            format!("已就绪（{}）", path.to_string_lossy()),
        ),
        None => (false, "未检测到 Antigravity CLI（agy.exe）".into()),
    };

    let (codex_ready, codex_detail) = match resolve_codex_binary() {
        Some(path) => (
            true,
            format!("已就绪（{}）", path.to_string_lossy()),
        ),
        None => (false, "未检测到 Codex CLI（codex）".into()),
    };

    Ok(AiProvidersStatus {
        antigravity_ready,
        antigravity_detail,
        codex_ready,
        codex_detail,
    })
}

#[tauri::command]
pub async fn ai_models_list(
    db: State<'_, DbState>,
    ai: State<'_, AiRuntimeState>,
    provider: String,
    force_refresh: Option<bool>,
) -> Result<Vec<AiModelOption>, String> {
    if !matches!(provider.as_str(), "antigravity" | "codex") {
        return Err(format!("不支持的 AI 引擎：{provider}"));
    }

    let force = force_refresh.unwrap_or(false);

    // Serve fresh in-memory cache immediately unless a forced refresh was requested
    if !force {
        let cache = ai.model_cache.lock().await;
        if let Some((fetched_at, models)) = cache.get(&provider) {
            if fetched_at.elapsed() < MODEL_CACHE_TTL && !models.is_empty() {
                return Ok(models.clone());
            }
        }
    }

    // Serialize live fetches per provider so concurrent callers share one probe subprocess
    let fetch_lock = ai.model_fetch_lock(&provider);
    let _fetch_guard = fetch_lock.lock().await;

    if !force {
        let cache = ai.model_cache.lock().await;
        if let Some((fetched_at, models)) = cache.get(&provider) {
            if fetched_at.elapsed() < MODEL_CACHE_TTL && !models.is_empty() {
                return Ok(models.clone());
            }
        }
    }

    let live_res = match provider.as_str() {
        "antigravity" => list_agy_models_live().await,
        "codex" => list_codex_models_live().await,
        _ => unreachable!(),
    };

    match live_res {
        Ok(models) if !models.is_empty() => {
            {
                let mut cache = ai.model_cache.lock().await;
                cache.insert(provider.clone(), (Instant::now(), models.clone()));
            }
            if let Ok(conn) = db.conn.lock() {
                save_persisted_models(&conn, &provider, &models);
            }
            Ok(models)
        }
        // Only successful model/list results may renew the frontend's Codex cache.
        // The UI retains its last list for offline use and shows the refresh error.
        Err(err) if provider == "codex" => Err(err),
        Ok(_) => Err("未返回可用模型列表".into()),
        _ => {
            // Preserve Antigravity's existing offline fallback order.
            {
                let cache = ai.model_cache.lock().await;
                if let Some((_, models)) = cache.get(&provider) {
                    if !models.is_empty() {
                        return Ok(models.clone());
                    }
                }
            }
            if let Ok(conn) = db.conn.lock() {
                let persisted = load_persisted_models(&conn, &provider);
                if !persisted.is_empty() {
                    return Ok(persisted);
                }
            }
            Ok(fallback_agy_models())
        }
    }
}

#[tauri::command]
pub fn chat_sessions_list(
    db: State<'_, DbState>,
    book_id: String,
) -> Result<Vec<ChatSession>, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    list_chat_sessions(&conn, &book_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn chat_session_create(
    db: State<'_, DbState>,
    book_id: String,
    scope: String,
    title: String,
    chapter_id: Option<String>,
    card_item_id: Option<String>,
    selection_quote: Option<String>,
    provider: String,
    model_id: String,
    reasoning_effort: String,
) -> Result<ChatSession, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    create_chat_session(
        &conn,
        &book_id,
        &scope,
        &title,
        chapter_id,
        card_item_id,
        selection_quote,
        &provider,
        &model_id,
        &reasoning_effort,
    )
}

#[tauri::command]
pub fn chat_messages_list(
    db: State<'_, DbState>,
    session_id: String,
) -> Result<Vec<ChatMessage>, String> {
    let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    list_chat_messages(&conn, &session_id)
}

#[tauri::command]
pub fn chat_read_attachment_data_url(
    db: State<'_, DbState>,
    session_id: String,
    relative_path: String,
) -> Result<Option<String>, String> {
    read_chat_attachment_data_url(&db.data_dir, &session_id, &relative_path)
}

fn default_prompt_for_attachments(inputs: &[ChatAttachmentInput]) -> String {
    let has_image = inputs.iter().any(|a| {
        a.image_data_url
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
            || a.image_zip_path
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
    });
    let has_formula = inputs
        .iter()
        .any(|a| a.kind.trim().eq_ignore_ascii_case("formula"));
    let has_text = inputs.iter().any(|a| {
        a.text
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    });

    if has_image && (has_formula || has_text) {
        "请结合图文解释".to_string()
    } else if has_image {
        "请解读这张图".to_string()
    } else if has_formula {
        "请拆解并推导这个公式".to_string()
    } else {
        "请解释这段内容".to_string()
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn chat_message_send(
    app: AppHandle,
    db: State<'_, DbState>,
    ai: State<'_, AiRuntimeState>,
    session_id: String,
    content: String,
    provider: Option<String>,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
    attachments: Option<Vec<ChatAttachmentInput>>,
) -> Result<ChatMessage, String> {
    let attachment_inputs = attachments.unwrap_or_default();
    let trimmed_content = content.trim().to_string();
    if trimmed_content.is_empty() && attachment_inputs.is_empty() {
        return Err("发送的消息内容不能为空".into());
    }
    let effective_content = if trimmed_content.is_empty() {
        default_prompt_for_attachments(&attachment_inputs)
    } else {
        trimmed_content.clone()
    };

    // Register active turn cancel channel (guards against concurrent sends on same session)
    let (cancel_tx, cancel_rx) = watch::channel(false);
    {
        let mut active = ai
            .active_chats
            .lock()
            .map_err(|_| "AI 对话运行态锁异常".to_string())?;
        if active.contains_key(&session_id) {
            return Err("当前对话正在生成回复，请等待完成或先点击停止".into());
        }
        active.insert(session_id.clone(), cancel_tx);
    }

    struct ChatActiveGuard {
        map: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, watch::Sender<bool>>>>,
        session_id: String,
    }
    impl Drop for ChatActiveGuard {
        fn drop(&mut self) {
            if let Ok(mut guard) = self.map.lock() {
                guard.remove(&self.session_id);
            }
        }
    }
    let _active_guard = ChatActiveGuard {
        map: std::sync::Arc::clone(&ai.active_chats),
        session_id: session_id.clone(),
    };

    // Load session, persist user message, and prepare isolated workspace + prompt
    let (session, effective_provider, effective_model, effective_effort, external_sid, prepared) = {
        let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
        let mut session = load_chat_session(&conn, &session_id)?
            .ok_or_else(|| format!("未找到对话会话：{session_id}"))?;

        let next_provider = provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&session.provider)
            .to_string();
        if !matches!(next_provider.as_str(), "antigravity" | "codex") {
            return Err(format!("不支持的 AI 引擎：{next_provider}"));
        }

        let next_model = model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&session.model_id)
            .to_string();
        let next_effort = reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&session.reasoning_effort)
            .to_string();

        // Clear external session if provider switched
        let next_ext_sid = if next_provider != session.provider {
            None
        } else {
            session.external_session_id.clone()
        };

        if next_provider != session.provider
            || next_model != session.model_id
            || next_effort != session.reasoning_effort
            || next_ext_sid != session.external_session_id
        {
            update_chat_session_runtime(
                &conn,
                &session.id,
                &next_provider,
                &next_model,
                &next_effort,
                next_ext_sid.as_deref(),
            )?;
            session.provider = next_provider.clone();
            session.model_id = next_model.clone();
            session.reasoning_effort = next_effort.clone();
            session.external_session_id = next_ext_sid.clone();
        }

        let prior_messages = list_chat_messages(&conn, &session.id)?;

        // Materialize quoted text / formula / image attachments into the session workspace
        let (turn_attachments, turn_images) = if attachment_inputs.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            materialize_chat_attachments(&conn, &db.data_dir, &session, &attachment_inputs)?
        };
        if trimmed_content.is_empty() && turn_attachments.is_empty() {
            return Err("发送的消息内容不能为空".into());
        }

        // Persist the user message immediately (including persisted attachment metadata)
        let user_msg = ChatMessage {
            id: format!("msg_{}", uuid::Uuid::new_v4().simple()),
            session_id: session.id.clone(),
            role: "user".into(),
            content: effective_content.clone(),
            source_ids: Vec::new(),
            external_sources: Vec::new(),
            attachments: turn_attachments.clone(),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        insert_chat_message(&conn, &user_msg)?;

        let prepared = prepare_chat_turn_workspace(
            &conn,
            &db.data_dir,
            &session,
            &effective_content,
            &prior_messages,
            next_ext_sid.is_some(),
            &turn_attachments,
            &turn_images,
        )?;

        (
            session,
            next_provider,
            next_model,
            next_effort,
            next_ext_sid,
            prepared,
        )
    };

    let assistant_msg_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
    let app_delta = app.clone();
    let sid_delta = session.id.clone();
    let mid_delta = assistant_msg_id.clone();

    let emit_delta = move |chunk: &str| {
        if !chunk.is_empty() {
            let _ = app_delta.emit(
                "folio://chat-delta",
                ChatDeltaEvent {
                    session_id: sid_delta.clone(),
                    message_id: mid_delta.clone(),
                    delta: chunk.to_string(),
                    done: false,
                },
            );
        }
    };

    let turn_res: Result<(String, String, bool), String> = if effective_provider == "antigravity" {
        match run_agy_turn_with_images(
            AgyPolicy::Chat,
            &prepared.workspace_dir,
            external_sid.as_deref(),
            &effective_model,
            &effective_effort,
            &prepared.prompt_text,
            &prepared.images,
            cancel_rx,
            |chunk| emit_delta(chunk),
            |_prog| {},
        )
        .await
        {
            Ok(outcome) => {
                let text = if !outcome.post_tool_text.trim().is_empty() {
                    outcome.post_tool_text
                } else {
                    outcome.full_text
                };
                Ok((outcome.session_id, text, outcome.cancelled))
            }
            Err(e) => Err(e),
        }
    } else {
        match run_codex_turn_with_images(
            CodexPolicy::Chat,
            &prepared.workspace_dir,
            external_sid.as_deref(),
            &effective_model,
            &effective_effort,
            &prepared.prompt_text,
            &prepared.images,
            cancel_rx,
            |chunk| emit_delta(chunk),
            |_prog| {},
        )
        .await
        {
            Ok(outcome) => Ok((outcome.thread_id, outcome.text, outcome.cancelled)),
            Err(e) => Err(e),
        }
    };

    // Emit final done=true event regardless of outcome so frontend exits streaming state
    let _ = app.emit(
        "folio://chat-delta",
        ChatDeltaEvent {
            session_id: session.id.clone(),
            message_id: assistant_msg_id.clone(),
            delta: String::new(),
            done: true,
        },
    );

    let (new_external_sid, raw_reply, cancelled) = turn_res.map_err(|e| redact_secrets(&e))?;

    if cancelled && raw_reply.trim().is_empty() {
        return Err("已停止生成回复".into());
    }

    let extracted = extract_chat_citations(&raw_reply, &prepared.known_source_ids);
    let final_content = if extracted.content.trim().is_empty() {
        if cancelled {
            "（已中止生成）".to_string()
        } else {
            return Err("AI 未返回有效回复内容".into());
        }
    } else {
        extracted.content
    };

    let assistant_msg = ChatMessage {
        id: assistant_msg_id,
        session_id: session.id.clone(),
        role: "assistant".into(),
        content: final_content,
        source_ids: extracted.source_ids,
        external_sources: extracted.external_sources,
        attachments: Vec::new(),
        created_at: chrono::Utc::now().to_rfc3339(),
    };

    {
        let conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
        insert_chat_message(&conn, &assistant_msg)?;
        let ext_to_save = if !new_external_sid.is_empty() {
            Some(new_external_sid.as_str())
        } else {
            external_sid.as_deref()
        };
        update_chat_session_runtime(
            &conn,
            &session.id,
            &effective_provider,
            &effective_model,
            &effective_effort,
            ext_to_save,
        )?;
    }

    Ok(assistant_msg)
}

#[tauri::command]
pub async fn chat_turn_cancel(
    ai: State<'_, AiRuntimeState>,
    session_id: String,
) -> Result<(), String> {
    if let Ok(active) = ai.active_chats.lock() {
        if let Some(tx) = active.get(&session_id) {
            let _ = tx.send(true);
        }
    }
    Ok(())
}

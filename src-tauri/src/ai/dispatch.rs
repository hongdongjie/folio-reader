use crate::ai::agy_acp::{run_agy_turn, AgyPolicy};
use crate::ai::codex_app::{run_codex_turn, CodexPolicy};
use crate::ai::desktop_notice::{
    show_summary_desktop_notice_if_background, SummaryDesktopNoticeRequest, SummaryNoticeOutcome,
};
use crate::ai::markdown_summary::{extract_markdown_summary_reply, select_figures_for_batch};
use crate::ai::redact::redact_secrets;
use crate::ai::regenerate::save_summary_dispatch_prefs;
use crate::ai::validator::extract_json_items_object;
use crate::ai::web_zip::{
    export_web_task_zip_with_figures, import_batch_map_into_db_with_options,
    recover_workspace_results_for_task, resolve_batch_result_file, scan_workspace_batch_results,
    BatchImportOptions, MAX_RESULT_ENTRY_BYTES,
};
use crate::ai::workspace::{
    batch_input_data, batch_is_executable, build_manual_dispatch_prompt_with_figures,
    build_summary_task, load_atomic_notes_skill, load_book_summary_seed,
    load_source_blocks_for_chapters, load_summary_task, select_next_dispatch_window, sha256_hex,
    upsert_summary_task, write_task_workspace_with_figures, MAX_BATCHES_PER_SESSION,
    MAX_SESSION_SOURCE_TOKENS,
};
use crate::ai::{ActiveDispatchEntry, AiRuntimeState};
use crate::contracts::{
    BookFigure, DispatchProgressEvent, DispatchStartResult, SourceBlock, SummaryTask,
};
use crate::db::{
    ensure_book_figures_indexed, load_book_figures, resolve_safe_subpath, DbState,
};
use rusqlite::{params, OptionalExtension};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

const LIVE_POLL_INTERVAL: Duration = Duration::from_millis(1500);
pub(crate) const INTER_WINDOW_PAUSE_MIN_MS: u64 = 5_000;
pub(crate) const INTER_WINDOW_PAUSE_MAX_MS: u64 = 12_000;

/// Samples a jittered inter-window pause in `[5s, 12s]` using OS-backed UUID v4 entropy
/// so multi-window summaries avoid fixed-interval back-to-back session cold starts.
pub(crate) fn sample_inter_window_pause() -> Duration {
    let b = *uuid::Uuid::new_v4().as_bytes();
    let raw = u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
    let span = INTER_WINDOW_PAUSE_MAX_MS - INTER_WINDOW_PAUSE_MIN_MS + 1;
    Duration::from_millis(INTER_WINDOW_PAUSE_MIN_MS + (raw % span))
}

fn emit_dispatch_progress(app: &AppHandle, event: DispatchProgressEvent) {
    let _ = app.emit("folio://dispatch-progress", event);
}

fn channel_scope_label(channel: &str) -> &'static str {
    match channel {
        "antigravity" => "Antigravity 章节总结",
        "codex" => "Codex 章节总结",
        "gemini_web_zip" => "Gemini 网页 ZIP 总结",
        _ => "章节总结",
    }
}

fn file_signature(path: &Path) -> Option<(u64, u128)> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return None;
    }
    let len = meta.len();
    if len == 0 || (len as usize) > MAX_RESULT_ENTRY_BYTES {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some((len, mtime))
}

fn merge_unique_ids(base: &mut Vec<String>, extra: &[String]) {
    for id in extra {
        if !base.iter().any(|existing| existing == id) {
            base.push(id.clone());
        }
    }
}

fn load_task_from_app(app: &AppHandle, data_dir: &Path, task_id: &str) -> Option<SummaryTask> {
    if let Some(db_state) = app.try_state::<DbState>() {
        if let Ok(conn) = db_state.conn.lock() {
            return load_summary_task(&conn, task_id).ok().flatten();
        }
    } else if let Ok(conn) = rusqlite::Connection::open(data_dir.join("folio.db")) {
        return load_summary_task(&conn, task_id).ok().flatten();
    }
    None
}

fn salvage_workspace_in_app(
    app: &AppHandle,
    data_dir: &Path,
    task_id: &str,
) -> (Vec<String>, Option<SummaryTask>) {
    let apply = |conn: &mut rusqlite::Connection, dir: &Path| {
        let Some(task) = load_summary_task(conn, task_id).ok().flatten() else {
            return (Vec::new(), None);
        };
        let salvaged = recover_workspace_results_for_task(conn, dir, &task)
            .map(|r| r.imported_batch_ids)
            .unwrap_or_default();
        let fresh = load_summary_task(conn, task_id).ok().flatten();
        (salvaged, fresh)
    };

    if let Some(db_state) = app.try_state::<DbState>() {
        if let Ok(mut conn) = db_state.conn.lock() {
            return apply(&mut conn, &db_state.data_dir);
        }
    } else if let Ok(mut conn) = rusqlite::Connection::open(data_dir.join("folio.db")) {
        return apply(&mut conn, data_dir);
    }
    (Vec::new(), None)
}

#[allow(clippy::too_many_arguments)]
pub async fn start_summary_dispatch(
    app: AppHandle,
    db: &DbState,
    ai: &AiRuntimeState,
    book_id: String,
    chapter_ids: Vec<String>,
    channel: String,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
    _regenerate: Option<bool>,
    resume_task_id: Option<String>,
) -> Result<DispatchStartResult, String> {
    if !matches!(channel.as_str(), "antigravity" | "codex" | "gemini_web_zip") {
        return Err(format!("不支持的总结通道：{channel}"));
    }

    // Prevent concurrent AI dispatch runs on the same book
    if channel != "gemini_web_zip" {
        let active = ai
            .active_dispatches
            .lock()
            .map_err(|_| "AI 运行态锁异常".to_string())?;
        if active.values().any(|entry| entry.book_id == book_id) {
            return Err("当前书籍已有正在运行的总结任务，请先等待完成或取消".into());
        }
    }

    let model_str = model_id.unwrap_or_default().trim().to_string();
    let effort_str = reasoning_effort.unwrap_or_default().trim().to_string();
    let (skill_content, skill_hash) = load_atomic_notes_skill();
    let prompt_hash = sha256_hex(&format!("folio-summary-v2-md\n{skill_hash}"));
    let resume_id_opt = resume_task_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    // Load seed, plan or resume task, write isolated workspace, and persist task row
    let (
        mut task,
        book_title,
        chapter_titles,
        _source_counts,
        workspace_dir,
        web_zip_payload,
        already_completed,
    ) = {
        let mut conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;

        if let Some(ref resume_id) = resume_id_opt {
            let existing = load_summary_task(&conn, resume_id)?
                .ok_or_else(|| format!("未找到可续跑的总结任务：{resume_id}"))?;
            if existing.book_id != book_id {
                return Err("续跑任务与当前书籍不匹配".into());
            }
            if existing.status == "outdated" {
                return Err("该总结任务已过期，请重新选择章节生成".into());
            }

            // Salvage any valid batch_N/result.json already present on disk before resuming
            let _ = recover_workspace_results_for_task(&mut conn, &db.data_dir, &existing);
            let mut task = load_summary_task(&conn, resume_id)?
                .ok_or_else(|| format!("未找到可续跑的总结任务：{resume_id}"))?;

            let _ = ensure_book_figures_indexed(&mut conn, &db.data_dir, &book_id);
            let seed = load_book_summary_seed(&conn, &book_id, &task.chapter_ids)?;
            let epub_abs = resolve_safe_subpath(&db.data_dir, &seed.epub_path).ok();
            let remaining_now = task.batches.iter().filter(|b| b.status != "ready").count();

            if remaining_now == 0 {
                task.status = "ready".into();
                task.error = None;
                task.updated_at = chrono::Utc::now().to_rfc3339();
                upsert_summary_task(&conn, &task)?;
                let ws = task
                    .workspace_path
                    .as_deref()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| db.data_dir.join("ai-workspaces").join(&task.id));
                (
                    task,
                    seed.book_title,
                    seed.chapter_titles,
                    HashMap::new(),
                    ws,
                    None,
                    true,
                )
            } else {
                task.channel = channel.clone();
                if !model_str.is_empty() {
                    task.model_id = model_str.clone();
                }
                if !effort_str.is_empty() {
                    task.reasoning_effort = effort_str.clone();
                }
                task.error = None;
                task.updated_at = chrono::Utc::now().to_rfc3339();

                let ws_dir = write_task_workspace_with_figures(
                    &db.data_dir,
                    &task,
                    &seed.book_title,
                    &seed.chapter_titles,
                    &seed.source_blocks,
                    &seed.figures,
                    epub_abs.as_deref(),
                    &skill_content,
                )?;
                task.workspace_path = Some(ws_dir.to_string_lossy().to_string());

                let mut source_counts = HashMap::new();
                for b in &task.batches {
                    source_counts.insert(b.id.clone(), b.source_ids.len());
                }

                let web_zip = if channel == "gemini_web_zip" {
                    task.status = "pending".into();
                    let payload = export_web_task_zip_with_figures(
                        &db.data_dir,
                        &task,
                        &seed.book_title,
                        &seed.chapter_titles,
                        &seed.source_blocks,
                        &seed.figures,
                        epub_abs.as_deref(),
                        &skill_content,
                    )?;
                    Some(payload)
                } else {
                    task.status = "running".into();
                    None
                };

                upsert_summary_task(&conn, &task)?;
                let pref_provider = matches!(channel.as_str(), "antigravity" | "codex")
                    .then_some(channel.as_str());
                let _ = save_summary_dispatch_prefs(
                    &conn,
                    Some(&channel),
                    pref_provider,
                    if task.model_id.is_empty() {
                        None
                    } else {
                        Some(&task.model_id)
                    },
                    if task.reasoning_effort.is_empty() {
                        None
                    } else {
                        Some(&task.reasoning_effort)
                    },
                );
                (
                    task,
                    seed.book_title,
                    seed.chapter_titles,
                    source_counts,
                    ws_dir,
                    web_zip,
                    false,
                )
            }
        } else {
            let _ = ensure_book_figures_indexed(&mut conn, &db.data_dir, &book_id);
            let seed = load_book_summary_seed(&conn, &book_id, &chapter_ids)?;
            let epub_abs = resolve_safe_subpath(&db.data_dir, &seed.epub_path).ok();
            let mut task = build_summary_task(
                &seed,
                &channel,
                &model_str,
                &effort_str,
                &skill_content,
                &prompt_hash,
                None,
                None,
            )?;

            let ws_dir = write_task_workspace_with_figures(
                &db.data_dir,
                &task,
                &seed.book_title,
                &seed.chapter_titles,
                &seed.source_blocks,
                &seed.figures,
                epub_abs.as_deref(),
                &skill_content,
            )?;
            task.workspace_path = Some(ws_dir.to_string_lossy().to_string());

            let mut source_counts = HashMap::new();
            for b in &task.batches {
                source_counts.insert(b.id.clone(), b.source_ids.len());
            }

            let web_zip = if channel == "gemini_web_zip" {
                task.status = "pending".into();
                let payload = export_web_task_zip_with_figures(
                    &db.data_dir,
                    &task,
                    &seed.book_title,
                    &seed.chapter_titles,
                    &seed.source_blocks,
                    &seed.figures,
                    epub_abs.as_deref(),
                    &skill_content,
                )?;
                Some(payload)
            } else {
                task.status = "running".into();
                None
            };

            upsert_summary_task(&conn, &task)?;
            let pref_provider =
                matches!(channel.as_str(), "antigravity" | "codex").then_some(channel.as_str());
            let _ = save_summary_dispatch_prefs(
                &conn,
                Some(&channel),
                pref_provider,
                if task.model_id.is_empty() {
                    None
                } else {
                    Some(&task.model_id)
                },
                if task.reasoning_effort.is_empty() {
                    None
                } else {
                    Some(&task.reasoning_effort)
                },
            );

            (
                task,
                seed.book_title,
                seed.chapter_titles,
                source_counts,
                ws_dir,
                web_zip,
                false,
            )
        }
    };

    if already_completed {
        let ready_ids: Vec<String> = task
            .batches
            .iter()
            .filter(|b| b.status == "ready")
            .map(|b| b.id.clone())
            .collect();
        let total_batches = task.batches.len();
        emit_dispatch_progress(
            &app,
            DispatchProgressEvent {
                book_id,
                book_title: Some(book_title),
                task_id: task.id.clone(),
                channel: Some(task.channel.clone()),
                phase: "completed".into(),
                progress_text: format!("所有 {total_batches} 个批次已从本地结果补录完成"),
                imported_batch_ids: ready_ids,
                remaining: 0,
                total_batches: Some(total_batches),
                error: None,
            },
        );
        return Ok(DispatchStartResult {
            task,
            web_zip: None,
        });
    }

    if channel == "gemini_web_zip" {
        return Ok(DispatchStartResult {
            task,
            web_zip: web_zip_payload,
        });
    }

    // Register cancel channel for single-conversation AI execution
    let (cancel_tx, cancel_rx) = watch::channel(false);
    {
        let mut active = ai
            .active_dispatches
            .lock()
            .map_err(|_| "AI 运行态锁异常".to_string())?;
        if active.values().any(|entry| entry.book_id == book_id) {
            return Err("当前书籍已有正在运行的总结任务".into());
        }
        active.insert(
            task.id.clone(),
            ActiveDispatchEntry {
                book_id: book_id.clone(),
                book_title: book_title.clone(),
                task_id: task.id.clone(),
                cancel_tx,
            },
        );
    }
    crate::tray::refresh_tray_status(&app);

    let active_map = Arc::clone(&ai.active_dispatches);
    let data_dir = db.data_dir.clone();
    let task_clone = task.clone();
    let book_title_clone = book_title.clone();
    let chapter_titles_clone = chapter_titles.clone();
    let skill_clone = skill_content.clone();

    tokio::spawn(async move {
        run_windowed_dispatch(
            app,
            active_map,
            data_dir,
            task_clone,
            book_title_clone,
            chapter_titles_clone,
            skill_clone,
            workspace_dir,
            cancel_rx,
        )
        .await;
    });

    // Guarantee status returned to caller is `running`
    task.status = "running".into();

    Ok(DispatchStartResult {
        task,
        web_zip: None,
    })
}

fn load_sources_in_app(
    app: &AppHandle,
    data_dir: &Path,
    book_id: &str,
    chapter_ids: &[String],
) -> Result<Vec<SourceBlock>, String> {
    if let Some(db_state) = app.try_state::<DbState>() {
        let conn = db_state
            .conn
            .lock()
            .map_err(|_| "数据库锁异常".to_string())?;
        load_source_blocks_for_chapters(&conn, book_id, chapter_ids)
    } else {
        let conn = rusqlite::Connection::open(data_dir.join("folio.db"))
            .map_err(|e| format!("打开数据库失败: {e}"))?;
        load_source_blocks_for_chapters(&conn, book_id, chapter_ids)
    }
}

fn load_figures_and_epub_in_app(
    app: &AppHandle,
    data_dir: &Path,
    book_id: &str,
) -> (Vec<BookFigure>, Option<PathBuf>) {
    let read_from_conn = |conn: &rusqlite::Connection, dir: &Path| {
        let figures = load_book_figures(conn, book_id, None).unwrap_or_default();
        let epub_rel: Option<String> = conn
            .query_row(
                "SELECT epub_path FROM books WHERE id = ?1",
                params![book_id],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten();
        let epub_abs = epub_rel
            .as_deref()
            .and_then(|rel| resolve_safe_subpath(dir, rel).ok());
        (figures, epub_abs)
    };
    if let Some(db_state) = app.try_state::<DbState>() {
        if let Ok(conn) = db_state.conn.lock() {
            return read_from_conn(&conn, &db_state.data_dir);
        }
    } else if let Ok(conn) = rusqlite::Connection::open(data_dir.join("folio.db")) {
        return read_from_conn(&conn, data_dir);
    }
    (Vec::new(), None)
}

fn compute_source_and_figure_counts(
    task: &SummaryTask,
    all_sources: &[SourceBlock],
    all_figures: &[BookFigure],
) -> (HashMap<String, usize>, HashMap<String, usize>) {
    let mut src_map = HashMap::new();
    let mut fig_map = HashMap::new();
    for b in &task.batches {
        if batch_is_executable(task, b) {
            match batch_input_data(task, b, all_sources) {
                Ok((srcs, _)) => {
                    let figs = select_figures_for_batch(b, &srcs, all_sources, all_figures);
                    src_map.insert(b.id.clone(), srcs.len());
                    fig_map.insert(b.id.clone(), figs.len());
                }
                Err(_) => {
                    src_map.insert(b.id.clone(), b.source_ids.len());
                    fig_map.insert(b.id.clone(), 0);
                }
            }
        } else {
            src_map.insert(b.id.clone(), b.source_ids.len());
            fig_map.insert(b.id.clone(), 0);
        }
    }
    (src_map, fig_map)
}

/// Polls the active task workspace every 1.5s while an AI session window runs and commits
/// finished `batch_N/result.md` (after one stability poll) or `batch_N/result.json` into SQLite
/// so completed chapters are never lost if a session times out, errors, or exits unexpectedly.
#[allow(clippy::too_many_arguments)]
fn spawn_live_batch_poller(
    app: AppHandle,
    data_dir: PathBuf,
    workspace_dir: PathBuf,
    book_id: String,
    book_title: String,
    task_id: String,
    channel: String,
    initial_batches: Vec<(String, bool)>,
    total_batches: usize,
    remaining_atomic: Arc<AtomicUsize>,
    run_imported_ids: Arc<std::sync::Mutex<Vec<String>>>,
    live_imported_sigs: Arc<std::sync::Mutex<HashMap<String, (PathBuf, u64, u128)>>>,
    mut stop_rx: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut known_ready: HashSet<String> = initial_batches
            .iter()
            .filter(|(_, ready)| *ready)
            .map(|(id, _)| id.clone())
            .collect();
        let all_batch_ids: Vec<String> = initial_batches.into_iter().map(|(id, _)| id).collect();
        let mut tried_sigs: HashMap<String, (PathBuf, u64, u128)> = HashMap::new();
        let mut pending_md_sigs: HashMap<String, (PathBuf, u64, u128)> = HashMap::new();

        loop {
            tokio::select! {
                changed = stop_rx.changed() => {
                    if changed.is_err() || *stop_rx.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(LIVE_POLL_INTERVAL) => {}
            }

            if *stop_rx.borrow() {
                break;
            }

            let ws_clone = workspace_dir.clone();
            let batch_ids_clone = all_batch_ids.clone();
            let known_clone = known_ready.clone();
            let mut tried_clone = tried_sigs.clone();
            let mut pending_md_clone = pending_md_sigs.clone();
            let app_clone = app.clone();
            let data_dir_clone = data_dir.clone();
            let book_id_clone = book_id.clone();
            let task_id_clone = task_id.clone();

            let poll_res = tokio::task::spawn_blocking(move || {
                let mut candidates: BTreeMap<String, String> = BTreeMap::new();
                let mut candidate_sigs: HashMap<String, (PathBuf, u64, u128)> = HashMap::new();

                for bid in &batch_ids_clone {
                    if known_clone.contains(bid) {
                        continue;
                    }
                    let Some(result_path) = resolve_batch_result_file(&ws_clone.join(bid)) else {
                        continue;
                    };
                    let Some((len, mtime)) = file_signature(&result_path) else {
                        continue;
                    };
                    let sig = (result_path.clone(), len, mtime);
                    if tried_clone.get(bid) == Some(&sig) {
                        continue;
                    }

                    // For streaming/plain-text result.md, require one consecutive unchanged poll (~1.5s)
                    // before live-committing to avoid importing a half-written draft mid-stream.
                    let is_md = result_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n.eq_ignore_ascii_case("result.md"))
                        .unwrap_or(false);
                    if is_md {
                        if pending_md_clone.get(bid) != Some(&sig) {
                            pending_md_clone.insert(bid.clone(), sig);
                            continue;
                        }
                    }

                    if let Ok(content) = std::fs::read_to_string(&result_path) {
                        tried_clone.insert(bid.clone(), sig.clone());
                        candidate_sigs.insert(bid.clone(), sig);
                        candidates.insert(bid.clone(), content);
                    }
                }

                if candidates.is_empty() {
                    return (tried_clone, pending_md_clone, candidate_sigs, None);
                }

                let report_res = if let Some(db_state) = app_clone.try_state::<DbState>() {
                    match db_state.conn.lock() {
                        Ok(mut conn) => import_batch_map_into_db_with_options(
                            &mut conn,
                            &db_state.data_dir,
                            &book_id_clone,
                            &task_id_clone,
                            &candidates,
                            BatchImportOptions::live_incremental(),
                        )
                        .ok(),
                        Err(_) => None,
                    }
                } else {
                    match rusqlite::Connection::open(data_dir_clone.join("folio.db")) {
                        Ok(mut conn) => import_batch_map_into_db_with_options(
                            &mut conn,
                            &data_dir_clone,
                            &book_id_clone,
                            &task_id_clone,
                            &candidates,
                            BatchImportOptions::live_incremental(),
                        )
                        .ok(),
                        Err(_) => None,
                    }
                };

                (tried_clone, pending_md_clone, candidate_sigs, report_res)
            })
            .await;

            let Ok((updated_tried, updated_pending_md, candidate_sigs, maybe_report)) = poll_res else {
                continue;
            };
            tried_sigs = updated_tried;
            pending_md_sigs = updated_pending_md;

            if let Some(report) = maybe_report {
                if !report.imported_batch_ids.is_empty() {
                    for bid in &report.imported_batch_ids {
                        known_ready.insert(bid.clone());
                        if let Some(sig) = candidate_sigs.get(bid) {
                            if let Ok(mut guard) = live_imported_sigs.lock() {
                                guard.insert(bid.clone(), sig.clone());
                            }
                        }
                    }
                    if let Ok(mut guard) = run_imported_ids.lock() {
                        merge_unique_ids(&mut guard, &report.imported_batch_ids);
                    }
                    remaining_atomic.store(report.remaining_batches, Ordering::Relaxed);
                    let ready_count = total_batches.saturating_sub(report.remaining_batches);
                    emit_dispatch_progress(
                        &app,
                        DispatchProgressEvent {
                            book_id: book_id.clone(),
                            book_title: Some(book_title.clone()),
                            task_id: task_id.clone(),
                            channel: Some(channel.clone()),
                            phase: "running".into(),
                            progress_text: format!(
                                "已实时入库 {ready_count}/{total_batches} 批（剩余 {} 批）…",
                                report.remaining_batches
                            ),
                            imported_batch_ids: report.imported_batch_ids,
                            remaining: report.remaining_batches,
                            total_batches: Some(total_batches),
                            error: None,
                        },
                    );
                    crate::tray::refresh_tray_status(&app);
                }
            }
        }
    })
}

#[allow(clippy::too_many_arguments)]
async fn run_windowed_dispatch(
    app: AppHandle,
    active_map: Arc<std::sync::Mutex<HashMap<String, ActiveDispatchEntry>>>,
    data_dir: PathBuf,
    task: SummaryTask,
    book_title: String,
    chapter_titles: HashMap<String, String>,
    skill_content: String,
    workspace_dir: PathBuf,
    cancel_rx: watch::Receiver<bool>,
) {
    let task_id = task.id.clone();
    execute_windowed_dispatch_loop(
        app.clone(),
        data_dir,
        task,
        book_title,
        chapter_titles,
        skill_content,
        workspace_dir,
        cancel_rx,
    )
    .await;

    // Always remove active dispatch entry on every exit path and refresh tray state
    if let Ok(mut map) = active_map.lock() {
        map.remove(&task_id);
    }
    crate::tray::refresh_tray_status(&app);
}

#[allow(clippy::too_many_arguments)]
async fn execute_windowed_dispatch_loop(
    app: AppHandle,
    data_dir: PathBuf,
    initial_task: SummaryTask,
    book_title: String,
    chapter_titles: HashMap<String, String>,
    skill_content: String,
    workspace_dir: PathBuf,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let book_id = initial_task.book_id.clone();
    let task_id = initial_task.id.clone();
    let channel = initial_task.channel.clone();
    let total_batches = initial_task.batches.len();
    let remaining_initial = initial_task
        .batches
        .iter()
        .filter(|b| b.status != "ready")
        .count();
    let ready_initial = total_batches.saturating_sub(remaining_initial);
    let scope_label = channel_scope_label(&channel);
    let provider_label = if channel == "antigravity" {
        "Antigravity (agy.exe acp)"
    } else {
        "Codex App Server"
    };

    let remaining_atomic = Arc::new(AtomicUsize::new(remaining_initial));
    let run_imported_ids = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let mut batch_retry_counts: HashMap<String, usize> = HashMap::new();
    let mut round: usize = 0;

    emit_dispatch_progress(
        &app,
        DispatchProgressEvent {
            book_id: book_id.clone(),
            book_title: Some(book_title.clone()),
            task_id: task_id.clone(),
            channel: Some(channel.clone()),
            phase: "connecting".into(),
            progress_text: if ready_initial > 0 {
                format!(
                    "已保留 {ready_initial}/{total_batches} 批 · 正在连接 {provider_label} 续跑剩余 {remaining_initial} 批..."
                )
            } else {
                format!("正在连接 {provider_label}...")
            },
            imported_batch_ids: Vec::new(),
            remaining: remaining_initial,
            total_batches: Some(total_batches),
            error: None,
        },
    );

    loop {
        if *cancel_rx.borrow() {
            let (salvaged, fresh_opt) = salvage_workspace_in_app(&app, &data_dir, &task_id);
            let mut run_imported = run_imported_ids
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            merge_unique_ids(&mut run_imported, &salvaged);
            finalize_cancelled_dispatch(
                &app,
                &data_dir,
                &book_id,
                &book_title,
                &task_id,
                &channel,
                total_batches,
                &remaining_atomic,
                run_imported,
                fresh_opt,
            );
            return;
        }

        let current_task =
            load_task_from_app(&app, &data_dir, &task_id).unwrap_or_else(|| initial_task.clone());
        let ready_before = current_task
            .batches
            .iter()
            .filter(|b| b.status == "ready")
            .count();
        let remaining_before = total_batches.saturating_sub(ready_before);
        remaining_atomic.store(remaining_before, Ordering::Relaxed);

        if remaining_before == 0 {
            let run_imported = run_imported_ids
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            finalize_completed_dispatch(
                &app,
                &data_dir,
                &book_id,
                &book_title,
                &task_id,
                &channel,
                scope_label,
                total_batches,
                run_imported,
            );
            return;
        }

        let all_sources = match load_sources_in_app(
            &app,
            &data_dir,
            &book_id,
            &current_task.chapter_ids,
        ) {
            Ok(s) => s,
            Err(err) => {
                let run_imported = run_imported_ids
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                finalize_error_dispatch(
                    &app,
                    &data_dir,
                    &book_id,
                    &book_title,
                    &task_id,
                    &channel,
                    scope_label,
                    total_batches,
                    &remaining_atomic,
                    run_imported,
                    &err,
                );
                return;
            }
        };

        let window_ids = select_next_dispatch_window(
            &current_task,
            &all_sources,
            MAX_BATCHES_PER_SESSION,
            MAX_SESSION_SOURCE_TOKENS,
        );
        if window_ids.is_empty() {
            let run_imported = run_imported_ids
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            let msg = format!(
                "已入库 {ready_before}/{total_batches} 批，剩余 {remaining_before} 批存在未就绪前置依赖"
            );
            update_task_status_in_app(&app, &data_dir, &task_id, "pending", Some(&msg));
            emit_dispatch_progress(
                &app,
                DispatchProgressEvent {
                    book_id: book_id.clone(),
                    book_title: Some(book_title.clone()),
                    task_id: task_id.clone(),
                    channel: Some(channel.clone()),
                    phase: "partial".into(),
                    progress_text: msg.clone(),
                    imported_batch_ids: run_imported,
                    remaining: remaining_before,
                    total_batches: Some(total_batches),
                    error: Some(msg.clone()),
                },
            );
            show_summary_desktop_notice_if_background(
                &app,
                SummaryDesktopNoticeRequest {
                    book_id,
                    book_title,
                    scope_label: scope_label.into(),
                    detail: msg,
                    outcome: SummaryNoticeOutcome::Partial,
                },
            );
            return;
        }

        // Refresh workspace files before each window so newly unlocked chapterMerge batches
        // have fresh `source.txt` / `notes.md` / `images/` / `PROMPT.md` / `MANIFEST.json`.
        let (all_figures, epub_abs) = load_figures_and_epub_in_app(&app, &data_dir, &book_id);
        if let Err(err) = write_task_workspace_with_figures(
            &data_dir,
            &current_task,
            &book_title,
            &chapter_titles,
            &all_sources,
            &all_figures,
            epub_abs.as_deref(),
            &skill_content,
        ) {
            let run_imported = run_imported_ids
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            finalize_error_dispatch(
                &app,
                &data_dir,
                &book_id,
                &book_title,
                &task_id,
                &channel,
                scope_label,
                total_batches,
                &remaining_atomic,
                run_imported,
                &err,
            );
            return;
        }

        round += 1;
        let (source_counts, figure_counts) =
            compute_source_and_figure_counts(&current_task, &all_sources, &all_figures);
        let dispatch_prompt = build_manual_dispatch_prompt_with_figures(
            &book_title,
            &workspace_dir,
            &current_task,
            &chapter_titles,
            &source_counts,
            &figure_counts,
            Some(&window_ids),
        );

        let is_multi_window = remaining_before > window_ids.len() || round > 1;
        let round_prefix = if is_multi_window {
            format!("第 {round} 轮会话（本批 {} 项）· ", window_ids.len())
        } else {
            String::new()
        };

        let app_prog = app.clone();
        let book_id_prog = book_id.clone();
        let book_title_prog = book_title.clone();
        let task_id_prog = task_id.clone();
        let channel_prog = channel.clone();
        let remaining_for_prog = Arc::clone(&remaining_atomic);
        let round_prefix_prog = round_prefix.clone();
        let emit_running = move |text: &str| {
            let current_remaining = remaining_for_prog.load(Ordering::Relaxed);
            let ready_count = total_batches.saturating_sub(current_remaining);
            let formatted = if ready_count > 0 {
                format!("已入库 {ready_count}/{total_batches} 批 · {round_prefix_prog}{text}")
            } else {
                format!("{round_prefix_prog}{text}")
            };
            emit_dispatch_progress(
                &app_prog,
                DispatchProgressEvent {
                    book_id: book_id_prog.clone(),
                    book_title: Some(book_title_prog.clone()),
                    task_id: task_id_prog.clone(),
                    channel: Some(channel_prog.clone()),
                    phase: "running".into(),
                    progress_text: formatted,
                    imported_batch_ids: Vec::new(),
                    remaining: current_remaining,
                    total_batches: Some(total_batches),
                    error: None,
                },
            );
        };

        emit_running("正在执行章节原子笔记生成会话...");

        let window_set: HashSet<&str> = window_ids.iter().map(String::as_str).collect();
        let initial_batch_states: Vec<(String, bool)> = current_task
            .batches
            .iter()
            .filter(|b| window_set.contains(b.id.as_str()))
            .map(|b| (b.id.clone(), b.status == "ready"))
            .collect();
        let live_imported_sigs: Arc<std::sync::Mutex<HashMap<String, (PathBuf, u64, u128)>>> =
            Arc::new(std::sync::Mutex::new(HashMap::new()));
        let (poll_stop_tx, poll_stop_rx) = watch::channel(false);
        let poller_handle = spawn_live_batch_poller(
            app.clone(),
            data_dir.clone(),
            workspace_dir.clone(),
            book_id.clone(),
            book_title.clone(),
            task_id.clone(),
            channel.clone(),
            initial_batch_states,
            total_batches,
            Arc::clone(&remaining_atomic),
            Arc::clone(&run_imported_ids),
            Arc::clone(&live_imported_sigs),
            poll_stop_rx,
        );

        let turn_result: Result<(String, bool), String> = if channel == "antigravity" {
            match run_agy_turn(
                AgyPolicy::ManualTask,
                &workspace_dir,
                None,
                &current_task.model_id,
                &current_task.reasoning_effort,
                &dispatch_prompt,
                cancel_rx.clone(),
                |_chunk| {},
                |prog| emit_running(prog),
            )
            .await
            {
                Ok(outcome) => {
                    let candidate = if !outcome.post_tool_text.trim().is_empty() {
                        outcome.post_tool_text
                    } else {
                        outcome.full_text
                    };
                    Ok((candidate, outcome.cancelled))
                }
                Err(err) => Err(err),
            }
        } else {
            match run_codex_turn(
                CodexPolicy::ManualTask,
                &workspace_dir,
                None,
                &current_task.model_id,
                &current_task.reasoning_effort,
                &dispatch_prompt,
                cancel_rx.clone(),
                |_chunk| {},
                |prog| emit_running(prog),
            )
            .await
            {
                Ok(outcome) => Ok((outcome.text, outcome.cancelled)),
                Err(err) => Err(err),
            }
        };

        // Stop live poller before finalization so DB writes never race
        let _ = poll_stop_tx.send(true);
        let _ = poller_handle.await;

        match turn_result {
            Ok((_, true)) => {
                let (salvaged, fresh_opt) = salvage_workspace_in_app(&app, &data_dir, &task_id);
                let mut run_imported = run_imported_ids
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                merge_unique_ids(&mut run_imported, &salvaged);
                finalize_cancelled_dispatch(
                    &app,
                    &data_dir,
                    &book_id,
                    &book_title,
                    &task_id,
                    &channel,
                    total_batches,
                    &remaining_atomic,
                    run_imported,
                    fresh_opt,
                );
                return;
            }
            Err(err) => {
                let (salvaged, fresh_opt) = salvage_workspace_in_app(&app, &data_dir, &task_id);
                let mut run_imported = run_imported_ids
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                merge_unique_ids(&mut run_imported, &salvaged);
                let ready_count = fresh_opt
                    .as_ref()
                    .map(|t| t.batches.iter().filter(|b| b.status == "ready").count())
                    .unwrap_or_else(|| {
                        total_batches.saturating_sub(remaining_atomic.load(Ordering::Relaxed))
                    });
                if total_batches.saturating_sub(ready_count) == 0 {
                    finalize_completed_dispatch(
                        &app,
                        &data_dir,
                        &book_id,
                        &book_title,
                        &task_id,
                        &channel,
                        scope_label,
                        total_batches,
                        run_imported,
                    );
                } else {
                    finalize_error_dispatch(
                        &app,
                        &data_dir,
                        &book_id,
                        &book_title,
                        &task_id,
                        &channel,
                        scope_label,
                        total_batches,
                        &remaining_atomic,
                        run_imported,
                        &err,
                    );
                }
                return;
            }
            Ok((final_reply, false)) => {
                let current_remaining = remaining_atomic.load(Ordering::Relaxed);
                emit_dispatch_progress(
                    &app,
                    DispatchProgressEvent {
                        book_id: book_id.clone(),
                        book_title: Some(book_title.clone()),
                        task_id: task_id.clone(),
                        channel: Some(channel.clone()),
                        phase: "importing".into(),
                        progress_text: format!("{round_prefix}正在校验并入库本轮总结结果..."),
                        imported_batch_ids: Vec::new(),
                        remaining: current_remaining,
                        total_batches: Some(total_batches),
                        error: None,
                    },
                );

                let fresh_task = load_task_from_app(&app, &data_dir, &task_id)
                    .unwrap_or_else(|| current_task.clone());

                // 1. Scan all still-pending executable batch result files
                let mut batch_map: BTreeMap<String, String> =
                    scan_workspace_batch_results(&workspace_dir, &fresh_task).unwrap_or_default();

                // 2. Also re-read any batch in this window that was live-imported earlier IF its file
                //    changed afterwards (e.g. AI revised result.md after validation feedback).
                if let Ok(sigs) = live_imported_sigs.lock() {
                    for (bid, prev_sig) in sigs.iter() {
                        if batch_map.contains_key(bid) {
                            continue;
                        }
                        if let Some(result_path) = resolve_batch_result_file(&workspace_dir.join(bid)) {
                            let cur_sig = file_signature(&result_path)
                                .map(|(len, mtime)| (result_path.clone(), len, mtime));
                            if cur_sig.as_ref() != Some(prev_sig) {
                                if let Ok(content) = std::fs::read_to_string(&result_path) {
                                    batch_map.insert(bid.clone(), content);
                                }
                            }
                        }
                    }
                }

                // 3. Single-batch fallback: extract Markdown or legacy JSON directly from reply text
                if window_ids.len() == 1 {
                    let target_bid = &window_ids[0];
                    let already_ready = fresh_task
                        .batches
                        .iter()
                        .any(|b| b.id == *target_bid && b.status == "ready");
                    if !already_ready && !batch_map.contains_key(target_bid) {
                        if let Some(raw_md) = extract_markdown_summary_reply(&final_reply) {
                            batch_map.insert(target_bid.clone(), raw_md);
                        } else if let Some(raw_obj) = extract_json_items_object(&final_reply) {
                            batch_map.insert(target_bid.clone(), raw_obj);
                        }
                    }
                }

                let mut round_errors: Vec<(String, String)> = Vec::new();
                if !batch_map.is_empty() {
                    let import_res = if let Some(db_state) = app.try_state::<DbState>() {
                        match db_state.conn.lock() {
                            Ok(mut conn) => import_batch_map_into_db_with_options(
                                &mut conn,
                                &db_state.data_dir,
                                &book_id,
                                &task_id,
                                &batch_map,
                                BatchImportOptions::window_finalize_import(),
                            ),
                            Err(_) => Err("数据库锁异常".into()),
                        }
                    } else {
                        match rusqlite::Connection::open(data_dir.join("folio.db")) {
                            Ok(mut conn) => import_batch_map_into_db_with_options(
                                &mut conn,
                                &data_dir,
                                &book_id,
                                &task_id,
                                &batch_map,
                                BatchImportOptions::window_finalize_import(),
                            ),
                            Err(e) => Err(format!("打开数据库失败: {e}")),
                        }
                    };

                    match import_res {
                        Ok(report) => {
                            if let Ok(mut guard) = run_imported_ids.lock() {
                                merge_unique_ids(&mut guard, &report.imported_batch_ids);
                            }
                            remaining_atomic.store(report.remaining_batches, Ordering::Relaxed);
                            for e in report.errors {
                                round_errors.push((e.batch_id, e.error));
                            }
                        }
                        Err(err) => {
                            let run_imported = run_imported_ids
                                .lock()
                                .map(|g| g.clone())
                                .unwrap_or_default();
                            finalize_error_dispatch(
                                &app,
                                &data_dir,
                                &book_id,
                                &book_title,
                                &task_id,
                                &channel,
                                scope_label,
                                total_batches,
                                &remaining_atomic,
                                run_imported,
                                &err,
                            );
                            return;
                        }
                    }
                }

                let after_task = load_task_from_app(&app, &data_dir, &task_id)
                    .unwrap_or_else(|| fresh_task.clone());
                let ready_after = after_task
                    .batches
                    .iter()
                    .filter(|b| b.status == "ready")
                    .count();
                let remaining_after = total_batches.saturating_sub(ready_after);
                remaining_atomic.store(remaining_after, Ordering::Relaxed);

                if remaining_after == 0 {
                    let run_imported = run_imported_ids
                        .lock()
                        .map(|g| g.clone())
                        .unwrap_or_default();
                    finalize_completed_dispatch(
                        &app,
                        &data_dir,
                        &book_id,
                        &book_title,
                        &task_id,
                        &channel,
                        scope_label,
                        total_batches,
                        run_imported,
                    );
                    return;
                }

                let newly_ready = ready_after.saturating_sub(ready_before);
                let err_summary = if round_errors.is_empty() {
                    None
                } else {
                    Some(
                        round_errors
                            .iter()
                            .map(|(bid, err)| format!("{bid}: {err}"))
                            .collect::<Vec<_>>()
                            .join("\n"),
                    )
                };

                // Record error diagnostics onto task so the next retry window (or manual retry)
                // receives exact validation feedback.
                if let Some(ref summary) = err_summary {
                    update_task_status_in_app(&app, &data_dir, &task_id, "running", Some(summary));
                }

                // Decide whether to automatically proceed to the next clean session window:
                // - If we made progress (newly_ready > 0), proceed cleanly to the remaining batches.
                // - If 0 progress AND we have actionable validation diagnostics, allow at most 1
                //   automatic self-correction retry per failing batch to avoid infinite loops.
                let can_auto_retry = if newly_ready > 0 {
                    for (bid, _) in &round_errors {
                        *batch_retry_counts.entry(bid.clone()).or_insert(0) += 1;
                    }
                    true
                } else if !round_errors.is_empty() {
                    let mut eligible = true;
                    for (bid, _) in &round_errors {
                        let count = batch_retry_counts.entry(bid.clone()).or_insert(0);
                        *count += 1;
                        if *count > 1 {
                            eligible = false;
                        }
                    }
                    eligible
                } else {
                    false
                };

                if can_auto_retry {
                    let run_imported_now = run_imported_ids
                        .lock()
                        .map(|g| g.clone())
                        .unwrap_or_default();
                    emit_dispatch_progress(
                        &app,
                        DispatchProgressEvent {
                            book_id: book_id.clone(),
                            book_title: Some(book_title.clone()),
                            task_id: task_id.clone(),
                            channel: Some(channel.clone()),
                            phase: "running".into(),
                            progress_text: if newly_ready > 0 {
                                format!(
                                    "已完成第 {round} 轮会话（累计入库 {ready_after}/{total_batches} 批），正在开启下一轮干净会话处理剩余 {remaining_after} 批…"
                                )
                            } else {
                                format!(
                                    "第 {round} 轮部分批次未通过校验，正在自动开启纠错会话…"
                                )
                            },
                            imported_batch_ids: run_imported_now,
                            remaining: remaining_after,
                            total_batches: Some(total_batches),
                            error: None,
                        },
                    );
                    crate::tray::refresh_tray_status(&app);

                    // Jittered respectful pause between sessions; wakes immediately on cancel
                    let inter_window_pause = sample_inter_window_pause();
                    tokio::select! {
                        changed = cancel_rx.changed() => {
                            if changed.is_ok() && *cancel_rx.borrow() {
                                continue;
                            }
                        }
                        _ = tokio::time::sleep(inter_window_pause) => {}
                    }
                    continue;
                }

                // No further automatic progress possible — finalize cleanly as failed or partial
                let run_imported = run_imported_ids
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                let failed_all = ready_after == 0;
                let final_status = if failed_all { "failed" } else { "pending" };
                let final_err = err_summary.clone().unwrap_or_else(|| {
                    if failed_all {
                        "AI 会话结束但未产出有效的批次 result.md 文件".into()
                    } else {
                        format!(
                            "本轮已入库 {ready_after}/{total_batches} 批，仍有 {remaining_after} 批未完成，可点击继续剩余批次"
                        )
                    }
                });
                update_task_status_in_app(
                    &app,
                    &data_dir,
                    &task_id,
                    final_status,
                    Some(&final_err),
                );
                let phase = if failed_all { "failed" } else { "partial" };
                let progress_text = if failed_all {
                    if !round_errors.is_empty() {
                        format!("总结结果未通过严格校验（{} 批失败）", round_errors.len())
                    } else {
                        "未检测到可导入的结果文件".into()
                    }
                } else if !round_errors.is_empty() {
                    format!(
                        "已入库 {ready_after}/{total_batches} 批，{} 批校验未通过，剩余 {remaining_after} 批待处理",
                        round_errors.len()
                    )
                } else {
                    format!("已入库 {ready_after}/{total_batches} 批，仍有 {remaining_after} 批未完成")
                };
                emit_dispatch_progress(
                    &app,
                    DispatchProgressEvent {
                        book_id: book_id.clone(),
                        book_title: Some(book_title.clone()),
                        task_id: task_id.clone(),
                        channel: Some(channel.clone()),
                        phase: phase.into(),
                        progress_text: progress_text.clone(),
                        imported_batch_ids: run_imported,
                        remaining: remaining_after,
                        total_batches: Some(total_batches),
                        error: Some(final_err.clone()),
                    },
                );
                show_summary_desktop_notice_if_background(
                    &app,
                    SummaryDesktopNoticeRequest {
                        book_id,
                        book_title,
                        scope_label: scope_label.into(),
                        detail: if failed_all {
                            final_err
                        } else {
                            format!("{progress_text}：{final_err}")
                        },
                        outcome: if failed_all {
                            SummaryNoticeOutcome::Failed
                        } else {
                            SummaryNoticeOutcome::Partial
                        },
                    },
                );
                return;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_completed_dispatch(
    app: &AppHandle,
    data_dir: &Path,
    book_id: &str,
    book_title: &str,
    task_id: &str,
    channel: &str,
    scope_label: &str,
    total_batches: usize,
    run_imported: Vec<String>,
) {
    update_task_status_in_app(app, data_dir, task_id, "ready", None);
    let imported_len = run_imported.len().max(total_batches);
    let progress_text = format!("总结完成，已校验入库 {imported_len} 个批次");
    emit_dispatch_progress(
        app,
        DispatchProgressEvent {
            book_id: book_id.to_string(),
            book_title: Some(book_title.to_string()),
            task_id: task_id.to_string(),
            channel: Some(channel.to_string()),
            phase: "completed".into(),
            progress_text,
            imported_batch_ids: run_imported,
            remaining: 0,
            total_batches: Some(total_batches),
            error: None,
        },
    );
    show_summary_desktop_notice_if_background(
        app,
        SummaryDesktopNoticeRequest {
            book_id: book_id.to_string(),
            book_title: book_title.to_string(),
            scope_label: scope_label.into(),
            detail: format!("已校验入库 {imported_len} 个批次，可以返回查看总结。"),
            outcome: SummaryNoticeOutcome::Completed,
        },
    );
}

#[allow(clippy::too_many_arguments)]
fn finalize_cancelled_dispatch(
    app: &AppHandle,
    data_dir: &Path,
    book_id: &str,
    book_title: &str,
    task_id: &str,
    channel: &str,
    total_batches: usize,
    remaining_atomic: &AtomicUsize,
    run_imported: Vec<String>,
    fresh_opt: Option<SummaryTask>,
) {
    let ready_count = fresh_opt
        .as_ref()
        .map(|t| t.batches.iter().filter(|b| b.status == "ready").count())
        .unwrap_or_else(|| total_batches.saturating_sub(remaining_atomic.load(Ordering::Relaxed)));
    let remaining = total_batches.saturating_sub(ready_count);

    if remaining == 0 {
        update_task_status_in_app(app, data_dir, task_id, "ready", None);
        emit_dispatch_progress(
            app,
            DispatchProgressEvent {
                book_id: book_id.to_string(),
                book_title: Some(book_title.to_string()),
                task_id: task_id.to_string(),
                channel: Some(channel.to_string()),
                phase: "completed".into(),
                progress_text: format!("总结完成，已校验入库 {total_batches} 个批次"),
                imported_batch_ids: run_imported,
                remaining: 0,
                total_batches: Some(total_batches),
                error: None,
            },
        );
        return;
    }

    let note = if ready_count > 0 {
        Some(format!(
            "已手动停止任务，已保留入库 {ready_count}/{total_batches} 批，剩余 {remaining} 批可继续生成"
        ))
    } else {
        None
    };
    update_task_status_in_app(app, data_dir, task_id, "interrupted", note.as_deref());
    emit_dispatch_progress(
        app,
        DispatchProgressEvent {
            book_id: book_id.to_string(),
            book_title: Some(book_title.to_string()),
            task_id: task_id.to_string(),
            channel: Some(channel.to_string()),
            phase: "interrupted".into(),
            progress_text: if ready_count > 0 {
                format!("已停止总结任务（已保留入库 {ready_count}/{total_batches} 批）")
            } else {
                "已手动停止总结任务".into()
            },
            imported_batch_ids: run_imported,
            remaining,
            total_batches: Some(total_batches),
            error: note,
        },
    );
}

#[allow(clippy::too_many_arguments)]
fn finalize_error_dispatch(
    app: &AppHandle,
    data_dir: &Path,
    book_id: &str,
    book_title: &str,
    task_id: &str,
    channel: &str,
    scope_label: &str,
    total_batches: usize,
    remaining_atomic: &AtomicUsize,
    run_imported: Vec<String>,
    err: &str,
) {
    let remaining = remaining_atomic.load(Ordering::Relaxed);
    let ready_count = total_batches.saturating_sub(remaining);
    let safe_err = redact_secrets(err);
    let progress_text = if ready_count > 0 {
        format!("总结中断（已保留入库 {ready_count}/{total_batches} 批，剩余 {remaining} 批可续跑）")
    } else {
        "总结执行失败".into()
    };
    let notice_detail = if ready_count > 0 {
        format!("已保留入库 {ready_count}/{total_batches} 批，剩余 {remaining} 批可继续：{safe_err}")
    } else {
        safe_err.clone()
    };
    update_task_status_in_app(app, data_dir, task_id, "failed", Some(&safe_err));
    emit_dispatch_progress(
        app,
        DispatchProgressEvent {
            book_id: book_id.to_string(),
            book_title: Some(book_title.to_string()),
            task_id: task_id.to_string(),
            channel: Some(channel.to_string()),
            phase: "failed".into(),
            progress_text,
            imported_batch_ids: run_imported,
            remaining,
            total_batches: Some(total_batches),
            error: Some(safe_err),
        },
    );
    show_summary_desktop_notice_if_background(
        app,
        SummaryDesktopNoticeRequest {
            book_id: book_id.to_string(),
            book_title: book_title.to_string(),
            scope_label: scope_label.into(),
            detail: notice_detail,
            outcome: SummaryNoticeOutcome::Failed,
        },
    );
}

fn update_task_status_in_app(
    app: &AppHandle,
    data_dir: &Path,
    task_id: &str,
    status: &str,
    error: Option<&str>,
) {
    let apply = |conn: &rusqlite::Connection| {
        if let Ok(Some(mut task)) = load_summary_task(conn, task_id) {
            task.status = status.to_string();
            task.error = error.map(String::from);
            task.updated_at = chrono::Utc::now().to_rfc3339();
            let _ = upsert_summary_task(conn, &task);
        }
    };

    if let Some(db_state) = app.try_state::<DbState>() {
        if let Ok(conn) = db_state.conn.lock() {
            apply(&conn);
        }
    } else if let Ok(conn) = rusqlite::Connection::open(data_dir.join("folio.db")) {
        apply(&conn);
    }
}

pub fn cancel_summary_dispatch(
    db: &DbState,
    ai: &AiRuntimeState,
    book_id: &str,
    task_id: &str,
) -> Result<(), String> {
    let mut signalled_active = false;
    if let Ok(mut active) = ai.active_dispatches.lock() {
        if let Some(entry) = active.remove(task_id) {
            let _ = entry.cancel_tx.send(true);
            signalled_active = true;
        } else {
            // Also match by book_id if caller cancelled active run
            let matching_key = active
                .iter()
                .find(|(_, e)| e.book_id == book_id)
                .map(|(k, _)| k.clone());
            if let Some(k) = matching_key {
                if let Some(entry) = active.remove(&k) {
                    let _ = entry.cancel_tx.send(true);
                    signalled_active = true;
                }
            }
        }
    }

    let mut conn = db.conn.lock().map_err(|_| "数据库锁异常".to_string())?;
    if let Some(existing) = load_summary_task(&conn, task_id)? {
        if existing.book_id == book_id && existing.status == "running" {
            // Salvage any completed batches already written on disk before marking interrupted
            let _ = recover_workspace_results_for_task(&mut conn, &db.data_dir, &existing);
            if let Some(mut task) = load_summary_task(&conn, task_id)? {
                let total = task.batches.len();
                let ready = task.batches.iter().filter(|b| b.status == "ready").count();
                let remaining = total.saturating_sub(ready);
                if remaining == 0 {
                    task.status = "ready".into();
                    task.error = None;
                } else {
                    task.status = "interrupted".into();
                    if ready > 0 {
                        task.error = Some(format!(
                            "已手动停止任务，已保留入库 {ready}/{total} 批，剩余 {remaining} 批可继续生成"
                        ));
                    } else if !signalled_active {
                        task.error = Some("已停止总结任务".into());
                    }
                }
                task.updated_at = chrono::Utc::now().to_rfc3339();
                upsert_summary_task(&conn, &task)?;
            }
        }
    }
    Ok(())
}

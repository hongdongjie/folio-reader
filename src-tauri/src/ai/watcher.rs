use crate::ai::desktop_notice::{
    show_summary_desktop_notice_if_background, SummaryDesktopNoticeRequest, SummaryNoticeOutcome,
};
use crate::ai::redact::redact_secrets;
use crate::ai::web_zip::{extract_task_id_from_result_zip_name, import_web_zip_file};
use crate::ai::workspace::{home_dir, load_summary_task, upsert_summary_task};
use crate::contracts::{
    WatchDirConfig, WebZipAutoImportFailedEvent, WebZipAutoImportedEvent,
};
use crate::db::DbState;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager};

pub const WATCH_DIR_SETTINGS_KEY: &str = "web_zip_watch_dir";

pub fn default_watch_dir() -> String {
    if let Some(home) = home_dir() {
        let downloads = home.join("Downloads");
        if downloads.is_dir() {
            return downloads.to_string_lossy().to_string();
        }
    }
    String::new()
}

pub fn load_watch_dir_config(conn: &Connection) -> WatchDirConfig {
    let stored: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            params![WATCH_DIR_SETTINGS_KEY],
            |row| row.get(0),
        )
        .ok();

    if let Some(json) = stored {
        if let Ok(cfg) = serde_json::from_str::<WatchDirConfig>(&json) {
            return cfg;
        }
    }

    let dir_path = default_watch_dir();
    let enabled = !dir_path.is_empty();
    WatchDirConfig { dir_path, enabled }
}

pub fn save_watch_dir_config(conn: &Connection, cfg: &WatchDirConfig) -> Result<(), String> {
    let now = chrono::Utc::now().to_rfc3339();
    let value_json =
        serde_json::to_string(cfg).map_err(|e| format!("序列化监听目录配置失败: {e}"))?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![WATCH_DIR_SETTINGS_KEY, value_json, now],
    )
    .map_err(|e| format!("保存监听目录配置失败: {e}"))?;
    Ok(())
}

/// Active download-folder watcher handle. Dropping stops both the OS watcher and worker thread.
pub struct WatchHandle {
    _watcher: RecommendedWatcher,
    stop: Arc<AtomicBool>,
    pub dir_path: PathBuf,
}

impl Drop for WatchHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

pub fn start_watch_dir(
    app: AppHandle,
    data_dir: PathBuf,
    dir_path: &str,
) -> Result<WatchHandle, String> {
    let target = PathBuf::from(dir_path.trim());
    if dir_path.trim().is_empty() || !target.is_dir() {
        return Err(format!("下载监听目录不存在或不是有效目录：{dir_path}"));
    }

    let (tx, rx) = mpsc::channel::<PathBuf>();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = Arc::clone(&stop);

    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        let Ok(event) = res else { return };
        let relevant = matches!(
            event.kind,
            EventKind::Create(_) | EventKind::Modify(_) | EventKind::Any
        );
        if !relevant {
            return;
        }
        for path in event.paths {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if extract_task_id_from_result_zip_name(name).is_some() {
                    let _ = tx.send(path);
                }
            }
        }
    })
    .map_err(|e| format!("初始化下载目录监听器失败: {}", redact_secrets(&e.to_string())))?;

    watcher
        .watch(&target, RecursiveMode::NonRecursive)
        .map_err(|e| format!("监听目录失败: {}", redact_secrets(&e.to_string())))?;

    std::thread::Builder::new()
        .name("folio-webzip-watcher".into())
        .spawn(move || {
            let mut seen_signatures: HashMap<PathBuf, (u64, u128)> = HashMap::new();
            while !stop_worker.load(Ordering::SeqCst) {
                match rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(path) => {
                        handle_detected_result_zip(
                            &app,
                            &data_dir,
                            &path,
                            &mut seen_signatures,
                            &stop_worker,
                        );
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        })
        .map_err(|e| format!("启动下载监听处理线程失败: {e}"))?;

    Ok(WatchHandle {
        _watcher: watcher,
        stop,
        dir_path: target,
    })
}

fn file_signature(path: &Path) -> Option<(u64, u128)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some((meta.len(), mtime))
}

fn handle_detected_result_zip(
    app: &AppHandle,
    data_dir: &Path,
    path: &Path,
    seen_signatures: &mut HashMap<PathBuf, (u64, u128)>,
    stop: &AtomicBool,
) {
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
        return;
    };
    let Some(task_id) = extract_task_id_from_result_zip_name(&file_name) else {
        return;
    };

    // Wait briefly until browser finishes flushing/renaming the file (stable non-zero size)
    let mut stable_sig: Option<(u64, u128)> = None;
    for _ in 0..5 {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        std::thread::sleep(Duration::from_millis(250));
        let curr = file_signature(path);
        if curr.is_some() && curr == stable_sig {
            break;
        }
        stable_sig = curr;
    }

    let Some(sig) = stable_sig else {
        return;
    };
    if seen_signatures.get(path) == Some(&sig) {
        return;
    }

    let import_result = if let Some(db_state) = app.try_state::<DbState>() {
        let Ok(mut conn) = db_state.conn.lock() else {
            return;
        };
        try_auto_import_on_conn(&mut conn, &db_state.data_dir, &task_id, path)
    } else {
        let db_path = data_dir.join("folio.db");
        let Ok(mut conn) = Connection::open(&db_path) else {
            return;
        };
        try_auto_import_on_conn(&mut conn, data_dir, &task_id, path)
    };

    match import_result {
        AutoImportOutcome::Ignored => {}
        AutoImportOutcome::Imported {
            book_id,
            book_title,
            report,
        } => {
            seen_signatures.insert(path.to_path_buf(), sig);
            let err_summary = if report.errors.is_empty() {
                None
            } else {
                Some(
                    report
                        .errors
                        .iter()
                        .map(|e| format!("{}: {}", e.batch_id, e.error))
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
            };

            if !report.imported_batch_ids.is_empty() {
                let remaining = report.remaining_batches;
                let imported_count = report.imported_batch_ids.len();
                let _ = app.emit(
                    "folio://web-zip-auto-imported",
                    WebZipAutoImportedEvent {
                        book_id: book_id.clone(),
                        book_title: Some(book_title.clone()),
                        task_id: report.task_id,
                        file_name: file_name.clone(),
                        imported_batch_ids: report.imported_batch_ids,
                        remaining,
                        error: err_summary.clone(),
                    },
                );
                let has_partial = err_summary.is_some() || remaining > 0;
                let detail = if let Some(ref err) = err_summary {
                    format!(
                        "已自动导入 {file_name}（成功 {imported_count} 批，剩余 {remaining} 批）：{err}"
                    )
                } else if remaining > 0 {
                    format!("已自动导入 {file_name}（成功 {imported_count} 批，尚余 {remaining} 批）")
                } else {
                    format!("已自动导入 {file_name}（全部 {imported_count} 批已完成），可以返回查看总结。")
                };
                show_summary_desktop_notice_if_background(
                    app,
                    SummaryDesktopNoticeRequest {
                        book_id,
                        book_title,
                        scope_label: "Gemini 网页 ZIP 总结".into(),
                        detail,
                        outcome: if has_partial {
                            SummaryNoticeOutcome::Partial
                        } else {
                            SummaryNoticeOutcome::Completed
                        },
                    },
                );
            } else if let Some(err_text) = err_summary {
                let _ = app.emit(
                    "folio://web-zip-auto-import-failed",
                    WebZipAutoImportFailedEvent {
                        book_id: book_id.clone(),
                        book_title: Some(book_title.clone()),
                        task_id: report.task_id,
                        file_name: file_name.clone(),
                        error: err_text.clone(),
                    },
                );
                show_summary_desktop_notice_if_background(
                    app,
                    SummaryDesktopNoticeRequest {
                        book_id,
                        book_title,
                        scope_label: "Gemini 网页 ZIP 总结".into(),
                        detail: format!("{file_name} 校验未通过：{err_text}"),
                        outcome: SummaryNoticeOutcome::Failed,
                    },
                );
            }
        }
        AutoImportOutcome::Failed {
            book_id,
            book_title,
            task_id,
            error,
        } => {
            // Allow a brief grace window if the browser is still finishing writing/flushing a zip file.
            let recently_modified = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_millis().saturating_sub(sig.1) < 8_000)
                .unwrap_or(false);
            let lower_err = error.to_ascii_lowercase();
            let looks_transient_zip = lower_err.contains("无法解析结果 zip")
                || lower_err.contains("end of central directory")
                || lower_err.contains("corrupt");
            if recently_modified && looks_transient_zip {
                return;
            }

            seen_signatures.insert(path.to_path_buf(), sig);
            let safe_err = redact_secrets(&error);
            let _ = app.emit(
                "folio://web-zip-auto-import-failed",
                WebZipAutoImportFailedEvent {
                    book_id: book_id.clone(),
                    book_title: Some(book_title.clone()),
                    task_id,
                    file_name: file_name.clone(),
                    error: safe_err.clone(),
                },
            );
            show_summary_desktop_notice_if_background(
                app,
                SummaryDesktopNoticeRequest {
                    book_id,
                    book_title,
                    scope_label: "Gemini 网页 ZIP 总结".into(),
                    detail: format!("自动导入 {file_name} 失败：{safe_err}"),
                    outcome: SummaryNoticeOutcome::Failed,
                },
            );
        }
    }
}

enum AutoImportOutcome {
    Ignored,
    Imported {
        book_id: String,
        book_title: String,
        report: crate::contracts::ImportSummaryReport,
    },
    Failed {
        book_id: String,
        book_title: String,
        task_id: String,
        error: String,
    },
}

fn load_book_title(conn: &Connection, book_id: &str) -> String {
    conn.query_row(
        "SELECT title FROM books WHERE id = ?1",
        params![book_id],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or_default()
}

fn try_auto_import_on_conn(
    conn: &mut Connection,
    data_dir: &Path,
    task_id: &str,
    zip_path: &Path,
) -> AutoImportOutcome {
    let Ok(Some(mut task)) = load_summary_task(conn, task_id) else {
        return AutoImportOutcome::Ignored;
    };
    if task.status == "ready" || task.status == "outdated" {
        return AutoImportOutcome::Ignored;
    }
    let book_id = task.book_id.clone();
    let book_title = load_book_title(conn, &book_id);
    match import_web_zip_file(conn, data_dir, &book_id, task_id, zip_path) {
        Ok(report) => AutoImportOutcome::Imported {
            book_id,
            book_title,
            report,
        },
        Err(err) => {
            let safe_err = redact_secrets(&err);
            let has_ready = task.batches.iter().any(|b| b.status == "ready");
            task.error = Some(safe_err.clone());
            if !has_ready {
                task.status = "failed".into();
            }
            task.updated_at = chrono::Utc::now().to_rfc3339();
            let _ = upsert_summary_task(conn, &task);
            AutoImportOutcome::Failed {
                book_id,
                book_title,
                task_id: task.id,
                error: safe_err,
            }
        }
    }
}

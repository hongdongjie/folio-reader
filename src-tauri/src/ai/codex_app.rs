use crate::ai::agy_acp::{build_hidden_command, find_in_path};
use crate::ai::chat::ChatTurnImage;
use crate::ai::redact::{
    redact_secrets, resolve_contained_path, validate_manual_task_workspace, validate_workspace_dir,
};
use crate::contracts::AiModelOption;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{mpsc, oneshot, watch, Mutex};

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexPolicy {
    Chat,
    ManualTask,
    TextOnly,
}

#[derive(Debug, Clone)]
pub struct CodexTurnOutcome {
    pub thread_id: String,
    pub text: String,
    pub cancelled: bool,
}

/// Resolves the Codex CLI binary cleanly on Windows & POSIX without invoking login flows.
pub fn resolve_codex_binary() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("CODEX_BINARY") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let root = PathBuf::from(&local_app_data)
                .join("OpenAI")
                .join("Codex")
                .join("bin");
            if root.is_dir() {
                let mut candidates: Vec<(SystemTime, PathBuf)> = Vec::new();
                if let Ok(entries) = std::fs::read_dir(&root) {
                    for entry in entries.flatten() {
                        if entry.path().is_dir() {
                            let exe = entry.path().join("codex.exe");
                            if exe.is_file() {
                                let mtime = std::fs::metadata(&exe)
                                    .and_then(|m| m.modified())
                                    .unwrap_or(SystemTime::UNIX_EPOCH);
                                candidates.push((mtime, exe));
                            }
                        }
                    }
                }
                candidates.sort_by(|a, b| b.0.cmp(&a.0));
                if let Some((_, newest)) = candidates.into_iter().next() {
                    return Some(newest);
                }
            }
        }
        if let Ok(appdata) = std::env::var("APPDATA") {
            for name in ["codex.cmd", "codex.exe"] {
                let candidate = PathBuf::from(&appdata).join("npm").join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(found) = find_in_path(&["codex.exe", "codex.cmd", "codex.bat", "codex"]) {
            return Some(found);
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(found) = find_in_path(&["codex"]) {
            return Some(found);
        }
    }

    None
}

pub fn fallback_codex_models() -> Vec<AiModelOption> {
    vec![
        AiModelOption {
            id: "gpt-6-luna".into(),
            display_name: "GPT-6-Luna".into(),
            default_effort: "medium".into(),
            supported_efforts: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            is_default: true,
        },
        AiModelOption {
            id: "gpt-5.6-terra".into(),
            display_name: "GPT-5.6-Terra".into(),
            default_effort: "high".into(),
            supported_efforts: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
            ],
            is_default: false,
        },
    ]
}

fn reader_sandbox_config() -> Value {
    #[cfg(windows)]
    {
        json!({ "windows.sandbox": "unelevated" })
    }
    #[cfg(not(windows))]
    {
        Value::Null
    }
}

struct CodexRpcProcess {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<BTreeMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    next_id: u64,
    notif_rx: mpsc::UnboundedReceiver<Value>,
}

impl CodexRpcProcess {
    async fn spawn() -> Result<Self, String> {
        let bin = resolve_codex_binary()
            .ok_or_else(|| "未检测到 Codex CLI，请先安装 Codex".to_string())?;

        let mut cmd = build_hidden_command(&bin, &["app-server", "--stdio"]);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "启动 Codex app-server 失败: {}",
                redact_secrets(&e.to_string())
            )
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取 Codex 标准输入流".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取 Codex 标准输出流".to_string())?;
        let stderr = child.stderr.take();

        let stdin_arc = Arc::new(Mutex::new(stdin));
        let pending: Arc<Mutex<BTreeMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(BTreeMap::new()));
        let (notif_tx, notif_rx) = mpsc::unbounded_channel::<Value>();

        if let Some(err_stream) = stderr {
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_stream).lines();
                while let Ok(Some(_)) = reader.next_line().await {}
            });
        }

        let pending_reader = Arc::clone(&pending);
        let stdin_reader = Arc::clone(&stdin_arc);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line_buf = Vec::new();
            loop {
                line_buf.clear();
                match reader.read_until(b'\n', &mut line_buf).await {
                    Ok(0) => break,
                    Ok(_) => {
                        if line_buf.len() > MAX_LINE_BYTES {
                            continue;
                        }
                        let Ok(line) = std::str::from_utf8(&line_buf) else {
                            continue;
                        };
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                            continue;
                        };

                        let has_id = msg.get("id").is_some();
                        let method = msg.get("method").and_then(Value::as_str);

                        if has_id && method.is_none() {
                            if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                                let tx = pending_reader.lock().await.remove(&id);
                                if let Some(tx) = tx {
                                    if let Some(err) = msg.get("error") {
                                        let err_msg = err
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("Codex 请求失败");
                                        let _ = tx.send(Err(redact_secrets(err_msg)));
                                    } else {
                                        let _ = tx.send(Ok(
                                            msg.get("result").cloned().unwrap_or(Value::Null),
                                        ));
                                    }
                                }
                            }
                        } else if has_id && method.is_some() {
                            // Server approval / user input requests — strictly decline outside sandbox
                            let req_id = msg.get("id").cloned().unwrap_or(Value::Null);
                            let m = method.unwrap_or("");
                            let resp = if m == "item/permissions/requestApproval" {
                                json!({ "id": req_id, "result": { "permissions": [], "scope": "turn" } })
                            } else if m.contains("requestApproval") {
                                json!({ "id": req_id, "result": { "decision": "decline" } })
                            } else if m == "tool/requestUserInput" {
                                json!({ "id": req_id, "result": { "answers": {} } })
                            } else {
                                json!({
                                    "id": req_id,
                                    "error": { "code": -32601, "message": "Client method is not supported" }
                                })
                            };
                            let mut s = stdin_reader.lock().await;
                            let _ = s.write_all(format!("{}\n", resp).as_bytes()).await;
                            let _ = s.flush().await;
                        } else if method.is_some() {
                            let _ = notif_tx.send(msg);
                        }
                    }
                    Err(_) => break,
                }
            }
            let mut map = pending_reader.lock().await;
            for (_, tx) in std::mem::take(&mut *map) {
                let _ = tx.send(Err("Codex app-server 进程已退出".into()));
            }
        });

        let mut proc = Self {
            child,
            stdin: stdin_arc,
            pending,
            next_id: 1,
            notif_rx,
        };

        proc.request(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "folio_reader",
                    "title": "Folio Reader",
                    "version": "0.1.0"
                }
            }),
            Duration::from_secs(20),
        )
        .await?;
        proc.notify("initialized", json!({})).await?;

        Ok(proc)
    }

    async fn send_raw(&self, value: Value) -> Result<(), String> {
        let mut s = self.stdin.lock().await;
        s.write_all(format!("{}\n", value).as_bytes())
            .await
            .map_err(|e| format!("写入 Codex 失败: {e}"))?;
        s.flush()
            .await
            .map_err(|e| format!("刷新 Codex 缓冲失败: {e}"))?;
        Ok(())
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        if let Err(err) = self
            .send_raw(json!({ "id": id, "method": method, "params": params }))
            .await
        {
            self.pending.lock().await.remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(format!("Codex 请求中断：{method}")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("Codex 请求超时：{method}"))
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.send_raw(json!({ "method": method, "params": params }))
            .await
    }

    async fn shutdown(mut self) {
        let _ = self.child.kill().await;
    }
}

pub fn parse_codex_model_list(val: &Value) -> Vec<AiModelOption> {
    let mut out = Vec::new();
    let Some(arr) = val.get("data").and_then(Value::as_array) else {
        return out;
    };
    for item in arr {
        let Some(id) = item
            .get("id")
            .or_else(|| item.get("model"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let display_name = item
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string();
        let supported_efforts: Vec<String> = item
            .get("supportedReasoningEfforts")
            .and_then(Value::as_array)
            .map(|effs| {
                effs.iter()
                    .filter_map(|e| {
                        e.as_str()
                            .or_else(|| e.get("reasoningEffort").and_then(Value::as_str))
                            .map(String::from)
                    })
                    .collect()
            })
            .filter(|v: &Vec<String>| !v.is_empty())
            .unwrap_or_else(|| vec!["medium".into(), "high".into()]);
        let default_effort = item
            .get("defaultReasoningEffort")
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| supported_efforts.first().cloned())
            .unwrap_or_else(|| "high".into());
        let is_default = item
            .get("isDefault")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        out.push(AiModelOption {
            id: id.to_string(),
            display_name,
            default_effort,
            supported_efforts,
            is_default,
        });
    }
    if !out.is_empty() && !out.iter().any(|m| m.is_default) {
        out[0].is_default = true;
    }
    out
}

/// Queries live available models from `codex app-server` with a safe timeout.
pub async fn list_codex_models_live() -> Result<Vec<AiModelOption>, String> {
    let mut proc = CodexRpcProcess::spawn().await?;
    let res = proc
        .request(
            "model/list",
            json!({ "limit": 50, "includeHidden": false }),
            Duration::from_secs(25),
        )
        .await;
    proc.shutdown().await;
    let val = res?;
    let models = parse_codex_model_list(&val);
    if models.is_empty() {
        Err("Codex 未返回可用模型".into())
    } else {
        Ok(models)
    }
}

fn is_missing_thread_error(err: &str) -> bool {
    let l = err.to_ascii_lowercase();
    (l.contains("thread") || l.contains("rollout") || l.contains("session"))
        && (l.contains("not found")
            || l.contains("not loaded")
            || l.contains("expired")
            || l.contains("does not exist")
            || l.contains("unknown")
            || l.contains("no rollout")
            || l.contains("could not find"))
}

/// Builds the Codex `turn/start` input items for a chat turn.
///
/// Raster images are emitted as `localImage` items only when their absolute path resolves inside
/// `validated_cwd` and the file exists; out-of-workspace or missing images are skipped.
pub fn build_codex_turn_input(
    validated_cwd: &Path,
    prompt_text: &str,
    images: &[ChatTurnImage],
) -> Vec<Value> {
    let mut input: Vec<Value> = vec![json!({ "type": "text", "text": prompt_text })];
    for img in images.iter().filter(|i| i.is_raster()) {
        let Some(raw) = img.abs_path.to_str() else {
            continue;
        };
        let Ok((_, real_rel)) = resolve_contained_path(validated_cwd, validated_cwd, raw, false)
        else {
            continue;
        };
        let contained = validated_cwd.join(&real_rel);
        let Ok(meta) = std::fs::symlink_metadata(&contained) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.file_type().is_symlink() {
            continue;
        }
        input.push(json!({
            "type": "localImage",
            "path": contained.to_string_lossy(),
        }));
    }
    input
}

/// Executes a single Codex App Server turn (either interactive chat or single-conversation summary dispatch).
#[allow(clippy::too_many_arguments)]
pub async fn run_codex_turn<FChunk, FProg>(
    policy: CodexPolicy,
    cwd: &Path,
    existing_thread_id: Option<&str>,
    model_id: &str,
    reasoning_effort: &str,
    prompt_text: &str,
    cancel_rx: watch::Receiver<bool>,
    on_chunk: FChunk,
    on_progress: FProg,
) -> Result<CodexTurnOutcome, String>
where
    FChunk: FnMut(&str),
    FProg: FnMut(&str),
{
    run_codex_turn_with_images(
        policy,
        cwd,
        existing_thread_id,
        model_id,
        reasoning_effort,
        prompt_text,
        &[],
        cancel_rx,
        on_chunk,
        on_progress,
    )
    .await
}

/// Executes a single Codex App Server turn with optional multimodal images.
#[allow(clippy::too_many_arguments)]
pub async fn run_codex_turn_with_images<FChunk, FProg>(
    policy: CodexPolicy,
    cwd: &Path,
    existing_thread_id: Option<&str>,
    model_id: &str,
    reasoning_effort: &str,
    prompt_text: &str,
    images: &[ChatTurnImage],
    mut cancel_rx: watch::Receiver<bool>,
    mut on_chunk: FChunk,
    mut on_progress: FProg,
) -> Result<CodexTurnOutcome, String>
where
    FChunk: FnMut(&str),
    FProg: FnMut(&str),
{
    let validated_cwd = match policy {
        CodexPolicy::Chat | CodexPolicy::TextOnly => validate_workspace_dir(cwd)?,
        CodexPolicy::ManualTask => validate_manual_task_workspace(cwd)?,
    };

    if *cancel_rx.borrow() {
        return Ok(CodexTurnOutcome {
            thread_id: existing_thread_id.unwrap_or("").to_string(),
            text: String::new(),
            cancelled: true,
        });
    }

    let model = model_id.trim();
    let effort = if reasoning_effort.trim().is_empty() {
        "high"
    } else {
        reasoning_effort.trim()
    };

    let mut proc = CodexRpcProcess::spawn().await?;
    let cwd_str = validated_cwd.to_string_lossy().to_string();
    let cfg = reader_sandbox_config();

    let thread_id = if let Some(prev_tid) = existing_thread_id {
        let mut params = json!({
            "threadId": prev_tid,
            "cwd": cwd_str,
            "approvalPolicy": "never"
        });
        if !model.is_empty() {
            params["model"] = json!(model);
        }
        if !cfg.is_null() {
            params["config"] = cfg.clone();
        }
        match proc
            .request("thread/resume", params, Duration::from_secs(120))
            .await
        {
            Ok(val) => val
                .get("thread")
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .unwrap_or(prev_tid)
                .to_string(),
            Err(err) if is_missing_thread_error(&err) => {
                let mut start_params = json!({
                    "cwd": cwd_str,
                    "approvalPolicy": "never",
                    "serviceName": "folio_reader"
                });
                if !model.is_empty() {
                    start_params["model"] = json!(model);
                }
                if !cfg.is_null() {
                    start_params["config"] = cfg.clone();
                }
                let val = match proc
                    .request("thread/start", start_params, Duration::from_secs(120))
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        proc.shutdown().await;
                        return Err(e);
                    }
                };
                val.get("thread")
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Codex 未返回 thread.id".to_string())?
                    .to_string()
            }
            Err(err) => {
                proc.shutdown().await;
                return Err(err);
            }
        }
    } else {
        let mut start_params = json!({
            "cwd": cwd_str,
            "approvalPolicy": "never",
            "serviceName": "folio_reader"
        });
        if !model.is_empty() {
            start_params["model"] = json!(model);
        }
        if !cfg.is_null() {
            start_params["config"] = cfg.clone();
        }
        let val = match proc
            .request("thread/start", start_params, Duration::from_secs(120))
            .await
        {
            Ok(v) => v,
            Err(e) => {
                proc.shutdown().await;
                return Err(e);
            }
        };
        val.get("thread")
            .and_then(|t| t.get("id"))
            .and_then(Value::as_str)
            .ok_or_else(|| "Codex 未返回 thread.id".to_string())?
            .to_string()
    };

    let sandbox_policy = match policy {
        CodexPolicy::ManualTask => json!({
            "type": "workspaceWrite",
            "writableRoots": [cwd_str],
            "networkAccess": false
        }),
        CodexPolicy::Chat => json!({
            "type": "readOnly",
            "networkAccess": true
        }),
        CodexPolicy::TextOnly => json!({
            "type": "readOnly",
            "networkAccess": false
        }),
    };

    let turn_input = build_codex_turn_input(&validated_cwd, prompt_text, images);
    let mut turn_params = json!({
        "threadId": thread_id,
        "input": turn_input,
        "cwd": cwd_str,
        "approvalPolicy": "never",
        "sandboxPolicy": sandbox_policy,
        "effort": effort,
        "summary": "concise"
    });
    if !model.is_empty() {
        turn_params["model"] = json!(model);
    }

    let start_turn_res = match proc
        .request("turn/start", turn_params, Duration::from_secs(180))
        .await
    {
        Ok(v) => v,
        Err(e) => {
            proc.shutdown().await;
            return Err(e);
        }
    };

    let turn_obj = start_turn_res.get("turn").cloned().unwrap_or(Value::Null);
    let turn_id = turn_obj
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    // Handle immediate completion snapshot if already finished
    let initial_status = turn_obj
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("");
    if matches!(initial_status, "completed" | "failed" | "interrupted") {
        let mut final_text = String::new();
        if let Some(items) = turn_obj.get("items").and_then(Value::as_array) {
            for item in items {
                if item.get("type").and_then(Value::as_str) == Some("agentMessage") {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        final_text = t.to_string();
                    }
                }
            }
        }
        proc.shutdown().await;
        if initial_status == "failed" {
            let msg = turn_obj
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Codex 执行失败");
            return Err(redact_secrets(msg));
        }
        if initial_status == "interrupted" {
            return Ok(CodexTurnOutcome {
                thread_id,
                text: final_text,
                cancelled: true,
            });
        }
        if !final_text.is_empty() {
            on_chunk(&final_text);
        }
        return Ok(CodexTurnOutcome {
            thread_id,
            text: final_text,
            cancelled: false,
        });
    }

    let idle_limit = match policy {
        CodexPolicy::ManualTask => Duration::from_secs(600),
        CodexPolicy::Chat => Duration::from_secs(300),
        CodexPolicy::TextOnly => Duration::from_secs(300),
    };
    let hard_deadline = Instant::now()
        + match policy {
            CodexPolicy::ManualTask => Duration::from_secs(3600),
            CodexPolicy::Chat => Duration::from_secs(600),
            CodexPolicy::TextOnly => Duration::from_secs(600),
        };
    let mut last_activity = Instant::now();
    let mut last_progress = Instant::now() - Duration::from_secs(10);
    let mut streamed_text = String::new();
    let mut completed_text: Option<String> = None;
    let mut cancelled = false;

    let loop_result: Result<(), String> = loop {
        let now = Instant::now();
        if now >= hard_deadline || now.duration_since(last_activity) >= idle_limit {
            if !turn_id.is_empty() {
                let _ = proc
                    .request(
                        "turn/interrupt",
                        json!({ "threadId": thread_id, "turnId": turn_id }),
                        Duration::from_secs(5),
                    )
                    .await;
            }
            break Err("Codex 响应超时".into());
        }
        let sleep_dur = (idle_limit - now.duration_since(last_activity))
            .min(hard_deadline.saturating_duration_since(now))
            .min(Duration::from_secs(2));

        tokio::select! {
            maybe_msg = proc.notif_rx.recv() => {
                let Some(msg) = maybe_msg else {
                    break Err("Codex app-server 连接已关闭".into());
                };
                let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                if let Some(ev_tid) = params.get("threadId").and_then(Value::as_str) {
                    if ev_tid != thread_id {
                        continue;
                    }
                }
                let ev_turn_id = params
                    .get("turnId")
                    .or_else(|| params.get("turn").and_then(|t| t.get("id")))
                    .or_else(|| params.get("item").and_then(|i| i.get("turnId")))
                    .and_then(Value::as_str);
                if let Some(etid) = ev_turn_id {
                    if !turn_id.is_empty() && etid != turn_id {
                        continue;
                    }
                }

                last_activity = Instant::now();

                match method {
                    "item/agentMessage/delta" => {
                        if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                            streamed_text.push_str(delta);
                            on_chunk(delta);
                            if policy == CodexPolicy::ManualTask && last_progress.elapsed() >= Duration::from_millis(600) {
                                last_progress = Instant::now();
                                let clean: String = delta
                                    .chars()
                                    .filter(|c| !c.is_control())
                                    .take(120)
                                    .collect();
                                if !clean.trim().is_empty() {
                                    on_progress(clean.trim());
                                }
                            }
                        }
                    }
                    "item/started" => {
                        if policy == CodexPolicy::ManualTask && last_progress.elapsed() >= Duration::from_millis(500) {
                            let item_type = params.get("item").and_then(|i| i.get("type")).and_then(Value::as_str).unwrap_or("");
                            let label = match item_type {
                                "commandExecution" => "正在运行本地校验脚本...",
                                "fileChange" => "正在写入批次总结文件...",
                                _ => "",
                            };
                            if !label.is_empty() {
                                last_progress = Instant::now();
                                on_progress(label);
                            }
                        }
                    }
                    "item/completed" => {
                        if params.get("item").and_then(|i| i.get("type")).and_then(Value::as_str) == Some("agentMessage") {
                            if let Some(text) = params.get("item").and_then(|i| i.get("text")).and_then(Value::as_str) {
                                completed_text = Some(text.to_string());
                            }
                        }
                    }
                    "error" => {
                        let will_retry = params.get("willRetry").and_then(Value::as_bool).unwrap_or(false);
                        if !will_retry {
                            let err_msg = params
                                .get("error")
                                .and_then(|e| e.get("message"))
                                .and_then(Value::as_str)
                                .unwrap_or("Codex 执行失败");
                            break Err(redact_secrets(err_msg));
                        }
                    }
                    "turn/completed" => {
                        let status = params.get("turn").and_then(|t| t.get("status")).and_then(Value::as_str).unwrap_or("completed");
                        match status {
                            "failed" => {
                                let err_msg = params
                                    .get("turn")
                                    .and_then(|t| t.get("error"))
                                    .and_then(|e| e.get("message"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("Codex 执行失败");
                                break Err(redact_secrets(err_msg));
                            }
                            "interrupted" => {
                                cancelled = true;
                                break Ok(());
                            }
                            _ => break Ok(()),
                        }
                    }
                    _ => {}
                }
            }
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    cancelled = true;
                    if !turn_id.is_empty() {
                        let _ = proc
                            .request(
                                "turn/interrupt",
                                json!({ "threadId": thread_id, "turnId": turn_id }),
                                Duration::from_secs(5),
                            )
                            .await;
                    }
                    break Ok(());
                }
            }
            _ = tokio::time::sleep(sleep_dur) => {}
        }
    };

    proc.shutdown().await;

    let final_text = completed_text.unwrap_or(streamed_text);
    match loop_result {
        Ok(()) => Ok(CodexTurnOutcome {
            thread_id,
            text: final_text,
            cancelled,
        }),
        Err(err) => {
            if cancelled {
                Ok(CodexTurnOutcome {
                    thread_id,
                    text: final_text,
                    cancelled: true,
                })
            } else {
                Err(err)
            }
        }
    }
}

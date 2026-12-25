use crate::ai::redact::{
    redact_secrets, resolve_contained_path, validate_batch_id, validate_manual_task_workspace,
    validate_workspace_dir,
};
use crate::ai::chat::{ChatTurnImage, MAX_CHAT_IMAGE_BYTES};
use crate::ai::workspace::{home_dir, manual_validator_js_sha256};
use crate::contracts::AiModelOption;
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, watch, Mutex};

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
const MAX_STDERR_TAIL_LINES: usize = 20;
const MAX_STDERR_LINE_CHARS: usize = 240;
const MAX_TRACE_ENTRIES: usize = 32;
const EFFORT_ORDER: [&str; 4] = ["low", "medium", "high", "xhigh"];
const PATH_KEYS: [&str; 7] = [
    "Path",
    "path",
    "TargetFile",
    "FilePath",
    "SearchPath",
    "DirectoryPath",
    "AbsolutePath",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgyPolicy {
    Chat,
    ManualTask,
    TextOnly,
}

#[derive(Debug, Clone)]
pub struct AgyAvailableModel {
    pub model_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyTurnDiagnostics {
    pub runtime_model: Option<String>,
    pub elapsed_ms: u64,
    pub idle_ms: u64,
    pub text_chunks: usize,
    pub text_chars: usize,
    pub thought_chunks: usize,
    pub tool_calls: usize,
    pub permission_requests: usize,
    pub other_updates: usize,
    pub timed_out_kind: Option<String>,
    pub stop_reason: Option<String>,
    pub trace: Vec<String>,
    pub stderr_tail: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct AgyTurnError {
    pub message: String,
    pub diagnostics: AgyTurnDiagnostics,
}

#[derive(Debug, Clone)]
pub struct AgyTurnOutcome {
    pub session_id: String,
    pub full_text: String,
    pub post_tool_text: String,
    pub cancelled: bool,
    pub diagnostics: AgyTurnDiagnostics,
}

pub fn find_in_path(candidates: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in candidates {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

/// Resolves the standard Antigravity CLI binary (`agy.exe`) safely without invoking auth flows
/// or reading credential files.
pub fn resolve_agy_binary() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("AGY_BINARY") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    if let Some(home) = home_dir() {
        let wrapper = home
            .join(".gemini")
            .join("antigravity-cli")
            .join("bin")
            .join("agentapi.bat");
        if wrapper.is_file() {
            if let Ok(content) = std::fs::read_to_string(&wrapper) {
                if let Some(exe) = parse_agentapi_wrapper_exe(&content) {
                    let p = PathBuf::from(exe);
                    if p.is_file() {
                        return Some(p);
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            for rel in [
                PathBuf::from("Programs")
                    .join("Antigravity")
                    .join("bin")
                    .join("agy.exe"),
                PathBuf::from("Antigravity").join("bin").join("agy.exe"),
            ] {
                let candidate = PathBuf::from(&local_app_data).join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(found) = find_in_path(&["agy.exe", "agy.cmd", "agy.bat", "agy"]) {
            return Some(found);
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(found) = find_in_path(&["agy"]) {
            return Some(found);
        }
    }

    None
}

fn parse_agentapi_wrapper_exe(content: &str) -> Option<String> {
    for line in content.lines() {
        let lower = line.to_ascii_lowercase();
        let Some(agentapi_idx) = lower.find("agentapi") else {
            continue;
        };
        let before = &line[..agentapi_idx].trim_end();
        if let Some(end_q) = before.rfind('"') {
            if let Some(start_q) = before[..end_q].rfind('"') {
                let candidate = &before[start_q + 1..end_q];
                if candidate.to_ascii_lowercase().ends_with(".exe") {
                    return Some(candidate.to_string());
                }
            }
        }
    }
    None
}

fn split_effort_suffix(model_id: &str) -> Option<(&str, &str)> {
    for effort in EFFORT_ORDER {
        let suffix = format!("-{effort}");
        if let Some(base) = model_id.strip_suffix(&suffix) {
            if !base.is_empty() {
                return Some((base, effort));
            }
        }
    }
    None
}

fn strip_effort_display_suffix(name: &str) -> String {
    for tag in [" (Low)", " (Medium)", " (High)", " (XHigh)"] {
        if name.len() > tag.len()
            && name[name.len() - tag.len()..].eq_ignore_ascii_case(tag)
        {
            return name[..name.len() - tag.len()].to_string();
        }
    }
    name.to_string()
}

fn collect_config_model_names(config_options: &[Value]) -> HashMap<String, String> {
    fn walk(options: &[Value], out: &mut HashMap<String, String>) {
        for opt in options {
            if let (Some(val), Some(name)) = (
                opt.get("value").and_then(Value::as_str),
                opt.get("name").and_then(Value::as_str),
            ) {
                out.insert(val.to_string(), name.to_string());
            }
            if let Some(nested) = opt.get("options").and_then(Value::as_array) {
                walk(nested, out);
            }
        }
    }
    let mut out = HashMap::new();
    for cfg in config_options {
        let is_model = cfg.get("category").and_then(Value::as_str) == Some("model")
            || cfg.get("id").and_then(Value::as_str) == Some("model");
        if is_model {
            if let Some(opts) = cfg.get("options").and_then(Value::as_array) {
                walk(opts, &mut out);
            }
        }
    }
    out
}

/// Groups Antigravity ACP models and reasoning effort variants identically to `agyAcpClient.js`.
pub fn group_agy_models(
    available_models: &[AgyAvailableModel],
    current_model_id: Option<&str>,
    config_options: &[Value],
) -> Vec<AiModelOption> {
    let config_names = collect_config_model_names(config_options);
    let mut counts: HashMap<String, usize> = HashMap::new();
    for entry in available_models {
        if let Some((base, _)) = split_effort_suffix(&entry.model_id) {
            *counts.entry(base.to_string()).or_insert(0) += 1;
        }
    }

    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, AiModelOption> = HashMap::new();

    for entry in available_models {
        let parts = split_effort_suffix(&entry.model_id);
        let grouped = parts
            .map(|(base, _)| {
                counts.get(base).copied().unwrap_or(0) >= 2 || config_names.contains_key(base)
            })
            .unwrap_or(false);

        let (id, effort, display_name) = if grouped {
            let (base, eff) = parts.unwrap();
            let display = config_names
                .get(base)
                .cloned()
                .unwrap_or_else(|| strip_effort_display_suffix(&entry.name));
            (base.to_string(), eff.to_string(), display)
        } else {
            (
                entry.model_id.clone(),
                "medium".to_string(),
                entry.name.clone(),
            )
        };

        if !groups.contains_key(&id) {
            order.push(id.clone());
            groups.insert(
                id.clone(),
                AiModelOption {
                    id: id.clone(),
                    display_name,
                    default_effort: "medium".into(),
                    supported_efforts: Vec::new(),
                    is_default: false,
                },
            );
        }

        let group = groups.get_mut(&id).unwrap();
        if !group.supported_efforts.iter().any(|e| e == &effort) {
            group.supported_efforts.push(effort.clone());
        }
        if current_model_id == Some(entry.model_id.as_str()) {
            group.is_default = true;
            group.default_effort = effort;
        }
    }

    let mut result: Vec<AiModelOption> = order
        .into_iter()
        .filter_map(|id| groups.remove(&id))
        .collect();

    for group in &mut result {
        group.supported_efforts.sort_by_key(|eff| {
            EFFORT_ORDER
                .iter()
                .position(|e| *e == eff.as_str())
                .unwrap_or(99)
        });
        if !group.is_default {
            group.default_effort = ["high", "medium"]
                .iter()
                .find(|eff| group.supported_efforts.iter().any(|s| s == *eff))
                .map(|s| s.to_string())
                .or_else(|| group.supported_efforts.first().cloned())
                .unwrap_or_else(|| "medium".into());
        }
    }

    if !result.is_empty() && !result.iter().any(|g| g.is_default) {
        result[0].is_default = true;
    }

    result
}

pub fn resolve_agy_runtime_model(
    available_models: &[AgyAvailableModel],
    current_model_id: Option<&str>,
    requested_model: &str,
    requested_effort: &str,
) -> Result<String, String> {
    let model = requested_model.trim();
    let effort = requested_effort.trim();

    if model.is_empty() {
        if let Some(curr) = current_model_id {
            if !curr.is_empty() {
                return Ok(curr.to_string());
            }
        }
        if let Some(first) = available_models.first() {
            return Ok(first.model_id.clone());
        }
        return Err("Antigravity 未返回任何可用模型".into());
    }

    if available_models.iter().any(|m| m.model_id == model) {
        return Ok(model.to_string());
    }

    if !effort.is_empty() {
        let candidate = format!("{model}-{effort}");
        if available_models.iter().any(|m| m.model_id == candidate) {
            return Ok(candidate);
        }
    }

    // Fallback to any matching effort variant of the same base model
    let prefix = format!("{model}-");
    if let Some(found) = available_models
        .iter()
        .find(|m| m.model_id.starts_with(&prefix))
    {
        return Ok(found.model_id.clone());
    }

    Err(format!(
        "Antigravity 模型或推理强度不可用：{model}{}",
        if effort.is_empty() {
            String::new()
        } else {
            format!("-{effort}")
        }
    ))
}

pub fn fallback_agy_models() -> Vec<AiModelOption> {
    vec![
        AiModelOption {
            id: "gemini-4-neon".into(),
            display_name: "Gemini 4 Neon".into(),
            default_effort: "high".into(),
            supported_efforts: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
            ],
            is_default: true,
        },
        AiModelOption {
            id: "gemini-4-carbon".into(),
            display_name: "Gemini 4 Carbon".into(),
            default_effort: "high".into(),
            supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
            is_default: false,
        },
        AiModelOption {
            id: "claude-opus-5-5".into(),
            display_name: "Claude Opus 5.5".into(),
            default_effort: "high".into(),
            supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
            is_default: false,
        },
        AiModelOption {
            id: "claude-sonnet-5-5".into(),
            display_name: "Claude Sonnet 5.5".into(),
            default_effort: "high".into(),
            supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
            is_default: false,
        },
    ]
}

fn batch_for_relative(rel: &Path, expected_filename: &str) -> Option<String> {
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    if parts.len() == 2
        && validate_batch_id(&parts[0]).is_ok()
        && parts[1] == expected_filename
    {
        Some(parts[0].clone())
    } else {
        None
    }
}

fn parse_node_validator_command(command: &str) -> Option<(String, Option<String>)> {
    // Reject shell metacharacters, redirections, pipes, variable expansions, control chars
    if command.trim().is_empty()
        || command.chars().any(|c| {
            matches!(
                c,
                ';' | '&'
                    | '|'
                    | '>'
                    | '<'
                    | '`'
                    | '$'
                    | '('
                    | ')'
                    | '{'
                    | '}'
                    | '%'
                    | '!'
                    | '^'
                    | '\''
            ) || (c as u32) < 0x20 && c != '\t'
        })
    {
        return None;
    }

    let mut tokens: Vec<(String, bool)> = Vec::new();
    let mut chars = command.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c == ' ' || c == '\t' {
            chars.next();
            continue;
        }
        if c == '"' {
            chars.next();
            let mut tok = String::new();
            let mut closed = false;
            for ch in chars.by_ref() {
                if ch == '"' {
                    closed = true;
                    break;
                }
                tok.push(ch);
            }
            if !closed || tok.is_empty() {
                return None;
            }
            tokens.push((tok, true));
        } else {
            let mut tok = String::new();
            while let Some(&ch) = chars.peek() {
                if ch == ' ' || ch == '\t' {
                    break;
                }
                if ch == '"' {
                    return None;
                }
                tok.push(ch);
                chars.next();
            }
            tokens.push((tok, false));
        }
    }

    if tokens.len() < 2 || tokens.len() > 3 {
        return None;
    }
    let bin = tokens[0].0.to_ascii_lowercase();
    if tokens[0].1 || (bin != "node" && bin != "node.exe") {
        return None;
    }

    for (tok, quoted) in &tokens[1..] {
        if !quoted
            && tok
                .chars()
                .any(|c| matches!(c, '[' | ']' | '*' | '?' | '~' | '#'))
        {
            return None;
        }
        #[cfg(not(windows))]
        if tok.contains('\\') {
            return None;
        }
    }

    let script = tokens[1].0.clone();
    let result_arg = tokens.get(2).map(|(t, _)| t.clone());
    Some((script, result_arg))
}

fn manual_validator_allowed(cwd: &Path, inputs: &[&Value], paths: &[String]) -> bool {
    let mut commands: Vec<&str> = Vec::new();
    let mut directories: Vec<&str> = Vec::new();
    for input in inputs {
        for key in ["CommandLine", "command", "cmd"] {
            if let Some(v) = input.get(key) {
                let Some(s) = v.as_str() else { return false };
                commands.push(s);
            }
        }
        for key in ["Cwd", "cwd"] {
            if let Some(v) = input.get(key) {
                let Some(s) = v.as_str() else { return false };
                directories.push(s);
            }
        }
    }

    let Some(&cmd) = commands.first() else {
        return false;
    };
    if commands.iter().any(|c| *c != cmd) {
        return false;
    }

    let Some((script, result_arg)) = parse_node_validator_command(cmd) else {
        return false;
    };

    let mut base = cwd.to_path_buf();
    if !directories.is_empty() {
        let dir0 = directories[0];
        if directories.iter().any(|d| *d != dir0) {
            return false;
        }
        let Ok((logical_dir, real_dir)) = resolve_contained_path(cwd, cwd, dir0, false) else {
            return false;
        };
        if logical_dir != real_dir {
            return false;
        }
        if !logical_dir.as_os_str().is_empty() {
            let Some(name) = logical_dir.to_str() else {
                return false;
            };
            if validate_batch_id(name).is_err() {
                return false;
            }
            base = cwd.join(&logical_dir);
            if !base.is_dir() {
                return false;
            }
        }
    }

    let Ok((val_rel, val_real_rel)) = resolve_contained_path(cwd, &base, &script, false) else {
        return false;
    };
    if val_rel != val_real_rel {
        return false;
    }
    let Some(batch_id) = batch_for_relative(&val_rel, "validate-result.cjs") else {
        return false;
    };

    let validator_full = cwd.join(&val_real_rel);
    let Ok(meta) = std::fs::symlink_metadata(&validator_full) else {
        return false;
    };
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return false;
    }

    // Require MANIFEST.json to explicitly list this batch as readyForManualRun == true
    let Ok(manifest_raw) = std::fs::read_to_string(cwd.join("MANIFEST.json")) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_str::<Value>(&manifest_raw) else {
        return false;
    };
    let ready_in_manifest = manifest
        .get("batches")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|item| item.get("batchId").and_then(Value::as_str) == Some(batch_id.as_str()))
        })
        .and_then(|item| item.get("readyForManualRun"))
        .and_then(Value::as_bool)
        == Some(true);
    if !ready_in_manifest {
        return false;
    }

    // Verify exact SHA-256 of validate-result.cjs against our embedded canonical validator
    let Ok(bytes) = std::fs::read(&validator_full) else {
        return false;
    };
    if bytes.is_empty() {
        return false;
    }
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_sha = hex::encode(hasher.finalize());
    if actual_sha != manual_validator_js_sha256() {
        return false;
    }

    let expected_md = PathBuf::from(&batch_id).join("result.md");
    let expected_json = PathBuf::from(&batch_id).join("result.json");
    let expected_default = expected_md.to_string_lossy().to_string();
    let (res_base, res_arg) = match result_arg.as_deref() {
        Some(arg) => (base.as_path(), arg),
        None => (cwd, expected_default.as_str()),
    };
    let Ok((out_rel, out_real_rel)) = resolve_contained_path(cwd, res_base, res_arg, true) else {
        return false;
    };
    let matches_allowed_result =
        (out_rel == expected_md && out_real_rel == expected_md)
            || (out_rel == expected_json && out_real_rel == expected_json);
    if !matches_allowed_result {
        return false;
    }

    paths
        .iter()
        .all(|p| resolve_contained_path(cwd, &base, p, false).is_ok())
}

/// Strictly evaluates `session/request_permission` tool calls against workspace containment rules.
pub fn evaluate_agy_permission(cwd: &Path, policy: AgyPolicy, tool: &Value) -> bool {
    let tool_obj = match tool.as_object() {
        Some(o) => o,
        None => return false,
    };

    let locations = tool_obj.get("locations");
    if locations.is_some() && !locations.unwrap().is_array() {
        return false;
    }

    let mut inputs: Vec<&Value> = Vec::new();
    for key in ["args", "rawInput"] {
        if let Some(v) = tool_obj.get(key) {
            if !v.is_object() {
                return false;
            }
            inputs.push(v);
        }
    }

    let mut paths: Vec<String> = Vec::new();
    if let Some(arr) = locations.and_then(Value::as_array) {
        for loc in arr {
            if let Some(s) = loc.as_str() {
                paths.push(s.to_string());
            } else if let Some(s) = loc.get("path").and_then(Value::as_str) {
                paths.push(s.to_string());
            } else {
                return false;
            }
        }
    }

    let kind = tool_obj.get("kind").and_then(Value::as_str).unwrap_or("");
    let name = tool_obj.get("name").and_then(Value::as_str).unwrap_or("");
    let name_lower = name.to_ascii_lowercase();

    match policy {
        AgyPolicy::TextOnly => false,
        AgyPolicy::Chat => {
            for input in &inputs {
                for key in [
                    "Path",
                    "path",
                    "FilePath",
                    "AbsolutePath",
                    "SearchPath",
                    "DirectoryPath",
                ] {
                    if let Some(v) = input.get(key) {
                        let Some(s) = v.as_str() else { return false };
                        paths.push(s.to_string());
                    }
                }
            }
            let Ok(valid_cwd) = validate_workspace_dir(cwd) else {
                return false;
            };
            if paths.is_empty() {
                return false;
            }
            if matches!(
                kind,
                "edit" | "write" | "create" | "delete" | "move" | "execute" | "command" | "terminal"
            ) {
                return false;
            }
            if [
                "write", "edit", "delete", "remove", "move", "exec", "command", "terminal", "shell",
            ]
            .iter()
            .any(|bad| name_lower.contains(bad))
            {
                return false;
            }
            if kind != "read"
                && kind != "search"
                && name_lower != "read_file"
                && name_lower != "view_file"
            {
                return false;
            }
            paths
                .iter()
                .all(|p| resolve_contained_path(&valid_cwd, &valid_cwd, p, false).is_ok())
        }
        AgyPolicy::ManualTask => {
            for input in &inputs {
                for key in PATH_KEYS {
                    if let Some(v) = input.get(key) {
                        let Some(s) = v.as_str() else { return false };
                        paths.push(s.to_string());
                    }
                }
            }
            let Ok(valid_cwd) = validate_manual_task_workspace(cwd) else {
                return false;
            };
            if [
                "delete", "remove", "move", "rename", "web", "fetch", "network", "mcp",
            ]
            .iter()
            .any(|bad| name_lower.contains(bad))
            {
                return false;
            }
            if !kind.is_empty()
                && !matches!(
                    kind,
                    "read"
                        | "search"
                        | "write"
                        | "edit"
                        | "create"
                        | "execute"
                        | "command"
                        | "terminal"
                        | "other"
                )
            {
                return false;
            }

            let by_name = match name_lower.as_str() {
                "read_file" | "list_dir" | "find_by_name" | "grep_search" | "view_file"
                | "view_file_outline" | "view_code_item" => Some("read"),
                "write_file"
                | "edit_file"
                | "write_to_file"
                | "replace_file_content"
                | "multi_replace_file_content"
                | "create_file"
                | "edit"
                | "write" => Some("write"),
                "run_command" | "execute" | "terminal" | "shell" | "bash" => Some("execute"),
                _ => None,
            };
            let by_kind = match kind {
                "read" | "search" => Some("read"),
                "write" | "edit" | "create" => Some("write"),
                "execute" | "command" | "terminal" => Some("execute"),
                _ => None,
            };
            if let (Some(a), Some(b)) = (by_name, by_kind) {
                if a != b {
                    return false;
                }
            }
            let Some(op) = by_name.or(by_kind) else {
                return false;
            };

            if op == "execute" {
                return manual_validator_allowed(&valid_cwd, &inputs, &paths);
            }
            if inputs.iter().any(|input| {
                ["CommandLine", "command", "cmd", "Cwd", "cwd"]
                    .iter()
                    .any(|k| input.get(*k).is_some())
            }) {
                return false;
            }
            if op == "read" {
                return !paths.is_empty()
                    && paths
                        .iter()
                        .all(|p| resolve_contained_path(&valid_cwd, &valid_cwd, p, false).is_ok());
            }
            if op == "write" {
                return !paths.is_empty()
                    && paths.iter().all(|p| {
                        match resolve_contained_path(&valid_cwd, &valid_cwd, p, true) {
                            Ok((logical_rel, real_rel)) => {
                                logical_rel == real_rel
                                    && (batch_for_relative(&logical_rel, "result.md").is_some()
                                        || batch_for_relative(&logical_rel, "result.json")
                                            .is_some())
                            }
                            Err(_) => false,
                        }
                    });
            }
            false
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AgyUpdateEvent {
    TextChunk(String),
    ThoughtChunk,
    ToolCall { kind: String, name: String },
    Permission { allowed: bool, tool: String, decision: String },
    Activity { kind: String },
}

fn truncate_diag_chars(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in input.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

pub(crate) fn select_agy_permission_option(
    policy: AgyPolicy,
    allowed: bool,
    options: &[Value],
) -> Option<String> {
    let target_kind = if allowed { "allow_once" } else { "reject_once" };
    let target_prefix = if allowed { "allow" } else { "reject" };

    options
        .iter()
        .find(|o| o.get("kind").and_then(Value::as_str) == Some(target_kind))
        .or_else(|| {
            // For denials, accept any reject*/deny option across all policies rather than
            // returning `cancelled` (which aborts the whole turn). For approvals, stay strict
            // `allow_once` in ManualTask and allow prefix/name fallback only in Chat/TextOnly.
            if !allowed || matches!(policy, AgyPolicy::Chat | AgyPolicy::TextOnly) {
                options
                    .iter()
                    .find(|o| {
                        let kind = o
                            .get("kind")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        kind.starts_with(target_prefix)
                    })
                    .or_else(|| {
                        options.iter().find(|o| {
                            let oid = o
                                .get("optionId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_ascii_lowercase();
                            if allowed {
                                oid.contains("allow")
                            } else {
                                oid.contains("reject") || oid.contains("deny")
                            }
                        })
                    })
            } else {
                None
            }
        })
        .and_then(|o| o.get("optionId"))
        .and_then(Value::as_str)
        .map(String::from)
}

fn extract_acp_content_text(content: &Value) -> Option<String> {
    if let Some(s) = content.as_str() {
        return (!s.is_empty()).then(|| s.to_string());
    }
    if let Some(obj) = content.as_object() {
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("text");
        if kind == "text" {
            if let Some(t) = obj.get("text").and_then(Value::as_str) {
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
        return None;
    }
    if let Some(arr) = content.as_array() {
        let mut combined = String::new();
        for item in arr {
            if let Some(part) = extract_acp_content_text(item) {
                combined.push_str(&part);
            }
        }
        if !combined.is_empty() {
            return Some(combined);
        }
    }
    None
}

pub(crate) fn parse_agy_session_update(update: &Value) -> AgyUpdateEvent {
    let su = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if su == "agent_message_chunk" {
        if let Some(text) = update.get("content").and_then(extract_acp_content_text) {
            return AgyUpdateEvent::TextChunk(text);
        }
        return AgyUpdateEvent::Activity {
            kind: "agent_message_chunk_non_text".into(),
        };
    }
    if su == "agent_thought_chunk" || su.contains("thought") {
        return AgyUpdateEvent::ThoughtChunk;
    }
    if su == "tool_call" || su == "tool_call_update" {
        let kind = update
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("other")
            .to_string();
        let name = update
            .get("name")
            .or_else(|| update.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        return AgyUpdateEvent::ToolCall { kind, name };
    }
    let label = if su.is_empty() {
        "unknown_update".to_string()
    } else {
        su.to_string()
    };
    AgyUpdateEvent::Activity { kind: label }
}

pub(crate) fn extract_acp_prompt_result_text(val: &Value) -> Option<String> {
    if let Some(t) = val.get("text").and_then(Value::as_str) {
        if !t.trim().is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(t) = val.get("content").and_then(extract_acp_content_text) {
        if !t.trim().is_empty() {
            return Some(t);
        }
    }
    if let Some(t) = val
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(extract_acp_content_text)
    {
        if !t.trim().is_empty() {
            return Some(t);
        }
    }
    None
}

#[derive(Debug, Default)]
pub(crate) struct AgyTraceRecorder {
    entries: Vec<(String, u64, u64, usize)>,
}

impl AgyTraceRecorder {
    pub(crate) fn record(&mut self, label: impl Into<String>, elapsed_ms: u64) {
        let clean = truncate_diag_chars(&redact_secrets(&label.into()), 80);
        if let Some(last) = self.entries.last_mut() {
            if last.0 == clean {
                last.2 = elapsed_ms;
                last.3 += 1;
                return;
            }
        }
        if self.entries.len() >= MAX_TRACE_ENTRIES {
            // Keep initial handshake milestones + latest activity tail
            let remove_idx = MAX_TRACE_ENTRIES / 2;
            if remove_idx < self.entries.len() {
                self.entries.remove(remove_idx);
            }
        }
        self.entries.push((clean, elapsed_ms, elapsed_ms, 1));
    }

    pub(crate) fn render(&self) -> Vec<String> {
        self.entries
            .iter()
            .map(|(label, first_ms, last_ms, count)| {
                let first_s = (*first_ms as f64) / 1000.0;
                if *count <= 1 {
                    format!("+{first_s:.1}s {label}")
                } else {
                    let last_s = (*last_ms as f64) / 1000.0;
                    format!("+{first_s:.1}s..+{last_s:.1}s {label} x{count}")
                }
            })
            .collect()
    }
}

pub(crate) fn build_agy_timeout_error(
    diagnostics: &AgyTurnDiagnostics,
    timed_out_kind: &str,
) -> String {
    let stderr_lower = diagnostics.stderr_tail.join("\n").to_ascii_lowercase();
    if [
        "unauthenticated",
        "unauthorized",
        "login required",
        "not logged in",
        " 401",
        "status 401",
    ]
    .iter()
    .any(|kw| stderr_lower.contains(kw))
    {
        return "Antigravity 认证状态异常，请先重新登录 Antigravity 后重试".into();
    }
    if [
        "429",
        "resource_exhausted",
        "rate limit",
        "rate_limit",
        "quota",
        "too many requests",
        "overloaded",
        "capacity",
    ]
    .iter()
    .any(|kw| stderr_lower.contains(kw))
    {
        return "Antigravity 响应超时（触发限流或服务排队，请稍后重试）".into();
    }

    let elapsed_secs = diagnostics.elapsed_ms / 1000;
    let idle_secs = diagnostics.idle_ms / 1000;
    if timed_out_kind == "hard_deadline"
        && diagnostics.thought_chunks > 0
        && diagnostics.text_chunks == 0
    {
        format!(
            "Antigravity 深度思考耗时超过上限（已思考 {elapsed_secs} 秒仍未输出结果），请重试或在生成总结页切换较快模型"
        )
    } else if timed_out_kind == "idle" {
        format!("Antigravity 响应超时（连续 {idle_secs} 秒未收到输出）")
    } else {
        format!("Antigravity 响应超时（已等待 {elapsed_secs} 秒）")
    }
}

struct AgyRpcProcess {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<BTreeMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    next_id: u64,
    session_cwds: Arc<Mutex<HashMap<String, PathBuf>>>,
    update_rx: mpsc::UnboundedReceiver<(String, AgyUpdateEvent)>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    supports_image_prompt: bool,
}

impl AgyRpcProcess {
    async fn snapshot_stderr(&self) -> Vec<String> {
        self.stderr_tail.lock().await.iter().cloned().collect()
    }

    async fn spawn(policy: AgyPolicy) -> Result<Self, String> {
        let bin = resolve_agy_binary()
            .ok_or_else(|| "未检测到 Antigravity CLI（agy.exe），请先安装 Antigravity".to_string())?;

        let mut cmd = build_hidden_command(&bin, &[
            "acp",
            "--stdio",
            "--sandbox",
            "--include-default-customizations=false",
        ]);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "启动 Antigravity ACP 失败: {}",
                redact_secrets(&e.to_string())
            )
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取 Antigravity ACP 标准输入流".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取 Antigravity ACP 标准输出流".to_string())?;
        let stderr = child.stderr.take();

        let stdin_arc = Arc::new(Mutex::new(stdin));
        let pending: Arc<Mutex<BTreeMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(BTreeMap::new()));
        let session_cwds: Arc<Mutex<HashMap<String, PathBuf>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(MAX_STDERR_TAIL_LINES)));
        let (update_tx, update_rx) = mpsc::unbounded_channel::<(String, AgyUpdateEvent)>();

        // Drain stderr continuously while retaining a bounded redacted ring buffer for diagnostics
        if let Some(err_stream) = stderr {
            let stderr_buf = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let clean = truncate_diag_chars(&redact_secrets(trimmed), MAX_STDERR_LINE_CHARS);
                    let mut guard = stderr_buf.lock().await;
                    if guard.len() >= MAX_STDERR_TAIL_LINES {
                        guard.pop_front();
                    }
                    guard.push_back(clean);
                }
            });
        }

        // Stdout JSON-RPC dispatcher
        let pending_reader = Arc::clone(&pending);
        let stdin_reader = Arc::clone(&stdin_arc);
        let cwds_reader = Arc::clone(&session_cwds);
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
                            let _ = update_tx.send((
                                String::new(),
                                AgyUpdateEvent::Activity {
                                    kind: "non_json_stdout".into(),
                                },
                            ));
                            continue;
                        };

                        let has_id = msg.get("id").is_some_and(|v| !v.is_null());
                        let method = msg.get("method").and_then(Value::as_str);

                        if has_id && method.is_none() {
                            let parsed_id = msg.get("id").and_then(|v| {
                                v.as_u64()
                                    .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
                            });
                            if let Some(id) = parsed_id {
                                let tx = pending_reader.lock().await.remove(&id);
                                if let Some(tx) = tx {
                                    if let Some(err) = msg.get("error") {
                                        let err_msg = err
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("Antigravity 请求失败");
                                        let code = err.get("code").and_then(Value::as_i64);
                                        let formatted = match code {
                                            Some(c) => format!("{err_msg} (code={c})"),
                                            None => err_msg.to_string(),
                                        };
                                        let _ = tx.send(Err(redact_secrets(&formatted)));
                                    } else {
                                        let _ =
                                            tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                                    }
                                }
                            }
                        } else if has_id && method.is_some() {
                            // Server request (e.g. session/request_permission)
                            let req_id = msg.get("id").cloned().unwrap_or(Value::Null);
                            let response = if method == Some("session/request_permission") {
                                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                                let sid = params
                                    .get("sessionId")
                                    .or_else(|| params.get("session_id"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                let tool = params.get("toolCall").cloned().unwrap_or(Value::Null);
                                let tool_label = tool
                                    .get("name")
                                    .or_else(|| tool.get("kind"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let cwd_opt = cwds_reader.lock().await.get(sid).cloned();
                                let allowed = cwd_opt
                                    .map(|cwd| evaluate_agy_permission(&cwd, policy, &tool))
                                    .unwrap_or(false);
                                let options = params
                                    .get("options")
                                    .and_then(Value::as_array)
                                    .cloned()
                                    .unwrap_or_default();
                                let selected_id =
                                    select_agy_permission_option(policy, allowed, &options);

                                let (outcome, decision) = match selected_id {
                                    Some(oid) => (
                                        json!({ "outcome": "selected", "optionId": oid }),
                                        if allowed { "allow" } else { "reject" }.to_string(),
                                    ),
                                    None => (
                                        json!({ "outcome": "cancelled" }),
                                        "cancelled".to_string(),
                                    ),
                                };
                                let _ = update_tx.send((
                                    sid.to_string(),
                                    AgyUpdateEvent::Permission {
                                        allowed,
                                        tool: tool_label,
                                        decision,
                                    },
                                ));
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "result": { "outcome": outcome }
                                })
                            } else {
                                let _ = update_tx.send((
                                    String::new(),
                                    AgyUpdateEvent::Activity {
                                        kind: format!("srv_req:{}", method.unwrap_or("unknown")),
                                    },
                                ));
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "error": { "code": -32601, "message": "Client method is not supported" }
                                })
                            };
                            let mut s = stdin_reader.lock().await;
                            let payload = format!("{}\n", response);
                            let _ = s.write_all(payload.as_bytes()).await;
                            let _ = s.flush().await;
                        } else if method == Some("session/update") {
                            let Some(params) = msg.get("params") else {
                                continue;
                            };
                            let sid = params
                                .get("sessionId")
                                .or_else(|| params.get("session_id"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let Some(update) = params.get("update") else {
                                continue;
                            };
                            let event = parse_agy_session_update(update);
                            let _ = update_tx.send((sid, event));
                        } else if let Some(other_method) = method {
                            let _ = update_tx.send((
                                String::new(),
                                AgyUpdateEvent::Activity {
                                    kind: format!("notif:{other_method}"),
                                },
                            ));
                        }
                    }
                    Err(_) => break,
                }
            }
            // Fail any remaining pending requests when stdout closes
            let mut map = pending_reader.lock().await;
            for (_, tx) in std::mem::take(&mut *map) {
                let _ = tx.send(Err("Antigravity ACP 进程已退出".into()));
            }
        });

        let mut proc = Self {
            child,
            stdin: stdin_arc,
            pending,
            next_id: 1,
            session_cwds,
            update_rx,
            stderr_tail,
            supports_image_prompt: false,
        };

        let init_result = proc
            .request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false
                },
                "clientInfo": {
                    "name": "folio_reader",
                    "title": "Folio Reader",
                    "version": "0.1.0"
                }
            }),
            Duration::from_secs(20),
        )
        .await?;

        proc.supports_image_prompt = init_result
            .get("agentCapabilities")
            .and_then(|c| c.get("promptCapabilities"))
            .and_then(|p| p.get("image"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        Ok(proc)
    }

    async fn send_raw(&self, value: Value) -> Result<(), String> {
        let mut s = self.stdin.lock().await;
        let line = format!("{}\n", value);
        s.write_all(line.as_bytes())
            .await
            .map_err(|e| format!("写入 Antigravity ACP 失败: {e}"))?;
        s.flush()
            .await
            .map_err(|e| format!("刷新 Antigravity ACP 缓冲失败: {e}"))?;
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
            .send_raw(json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params
            }))
            .await
        {
            self.pending.lock().await.remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(format!("Antigravity 请求中断：{method}")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("Antigravity 请求超时：{method}"))
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.send_raw(json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }))
        .await
    }

    async fn shutdown(mut self) {
        let _ = self.child.kill().await;
    }
}

pub fn build_hidden_command(bin: &Path, args: &[&str]) -> Command {
    #[cfg(windows)]
    {
        let is_script = bin
            .extension()
            .and_then(|s| s.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
            .unwrap_or(false);
        let mut cmd = if is_script {
            let mut c = Command::new("cmd.exe");
            c.arg("/C").arg(bin);
            c
        } else {
            Command::new(bin)
        };
        cmd.args(args);
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(bin);
        cmd.args(args);
        cmd
    }
}

fn parse_session_models(result: &Value) -> (Vec<AgyAvailableModel>, Option<String>, Vec<Value>) {
    let available: Vec<AgyAvailableModel> = result
        .get("models")
        .and_then(|m| m.get("availableModels"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|entry| {
                    let model_id = entry.get("modelId").and_then(Value::as_str)?.to_string();
                    let name = entry
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(&model_id)
                        .to_string();
                    Some(AgyAvailableModel { model_id, name })
                })
                .collect()
        })
        .unwrap_or_default();

    let current = result
        .get("models")
        .and_then(|m| m.get("currentModelId"))
        .and_then(Value::as_str)
        .map(String::from);

    let config_options = result
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    (available, current, config_options)
}

/// Queries live available models from standard `agy.exe acp` with a safe timeout.
pub async fn list_agy_models_live() -> Result<Vec<AiModelOption>, String> {
    let mut proc = AgyRpcProcess::spawn(AgyPolicy::Chat).await?;
    let probe_dir = std::env::temp_dir().join("folio-agy-probe");
    let _ = std::fs::create_dir_all(&probe_dir);

    let res = proc
        .request(
            "session/new",
            json!({
                "cwd": probe_dir.to_string_lossy(),
                "mcpServers": []
            }),
            Duration::from_secs(25),
        )
        .await;

    let output = match res {
        Ok(val) => {
            let (available, current, config_opts) = parse_session_models(&val);
            let grouped = group_agy_models(&available, current.as_deref(), &config_opts);
            if grouped.is_empty() {
                Err("Antigravity 返回空模型列表".into())
            } else {
                Ok(grouped)
            }
        }
        Err(err) => {
            let lower = err.to_ascii_lowercase();
            if lower.contains("auth")
                || lower.contains("unauthenticated")
                || lower.contains("credential")
                || lower.contains("401")
            {
                Err("Antigravity 尚未完成登录认证，请先在本机完成登录".into())
            } else {
                Err(err)
            }
        }
    };

    // Terminate the ephemeral probe subprocess immediately instead of waiting on `session/close`.
    proc.shutdown().await;
    output
}

fn is_missing_session_error(err: &str) -> bool {
    let l = err.to_ascii_lowercase();
    (l.contains("session") || l.contains("thread"))
        && (l.contains("not found")
            || l.contains("notfound")
            || l.contains("expired")
            || l.contains("removed")
            || l.contains("invalid")
            || l.contains("does not exist")
            || l.contains("unknown"))
}

/// Builds the ACP `session/prompt` prompt blocks for a chat turn.
///
/// When the agent advertises `promptCapabilities.image`, raster images are attached as native
/// ACP `image` blocks. Otherwise the text block is annotated with the workspace-relative paths so
/// an agent with read-only file tools can still inspect them.
pub fn build_agy_prompt_blocks(
    prompt_text: &str,
    images: &[ChatTurnImage],
    supports_image_prompt: bool,
) -> Vec<Value> {
    let mut text = prompt_text.to_string();
    let mut blocks: Vec<Value> = Vec::new();

    if supports_image_prompt {
        blocks.push(json!({ "type": "text", "text": text }));
        for img in images.iter().filter(|i| i.is_raster()) {
            let Ok(meta) = std::fs::metadata(&img.abs_path) else {
                continue;
            };
            if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_CHAT_IMAGE_BYTES as u64 {
                continue;
            }
            let Ok(bytes) = std::fs::read(&img.abs_path) else {
                continue;
            };
            if bytes.is_empty() || bytes.len() > MAX_CHAT_IMAGE_BYTES {
                continue;
            }
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            blocks.push(json!({
                "type": "image",
                "data": b64,
                "mimeType": img.mime_type,
            }));
        }
    } else if !images.is_empty() {
        let mut notes: Vec<String> = Vec::new();
        for img in images {
            let caption = img
                .caption
                .as_deref()
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .map(|c| format!("（{c}）"))
                .unwrap_or_default();
            notes.push(format!(
                "- {}{}",
                img.relative_in_workspace, caption
            ));
        }
        text.push_str(&format!(
            "\n\n本轮附带的图片已保存到工作目录（当前模型不支持直接接收图片，请用只读文件工具查看）：\n{}",
            notes.join("\n")
        ));
        blocks.push(json!({ "type": "text", "text": text }));
    } else {
        blocks.push(json!({ "type": "text", "text": text }));
    }

    blocks
}

/// Executes a single Antigravity ACP turn and returns structured redacted diagnostics on both
/// success and error.
#[allow(clippy::too_many_arguments)]
pub async fn run_agy_turn_with_diagnostics<FChunk, FProg>(
    policy: AgyPolicy,
    cwd: &Path,
    existing_session_id: Option<&str>,
    model_id: &str,
    reasoning_effort: &str,
    prompt_text: &str,
    images: &[ChatTurnImage],
    mut cancel_rx: watch::Receiver<bool>,
    mut on_chunk: FChunk,
    mut on_progress: FProg,
) -> Result<AgyTurnOutcome, AgyTurnError>
where
    FChunk: FnMut(&str),
    FProg: FnMut(&str),
{
    let turn_started = Instant::now();
    let mut trace = AgyTraceRecorder::default();
    let mut diagnostics = AgyTurnDiagnostics::default();

    let finalize_diag = |diag: &mut AgyTurnDiagnostics,
                         tr: &AgyTraceRecorder,
                         idle_since: Instant,
                         stderr_tail: Vec<String>| {
        diag.elapsed_ms = turn_started.elapsed().as_millis() as u64;
        diag.idle_ms = idle_since.elapsed().as_millis() as u64;
        diag.trace = tr.render();
        diag.stderr_tail = stderr_tail;
    };

    let validated_cwd = match policy {
        AgyPolicy::Chat | AgyPolicy::TextOnly => validate_workspace_dir(cwd),
        AgyPolicy::ManualTask => validate_manual_task_workspace(cwd),
    }
    .map_err(|message| {
        trace.record("validate_cwd_err", turn_started.elapsed().as_millis() as u64);
        finalize_diag(&mut diagnostics, &trace, turn_started, Vec::new());
        AgyTurnError {
            message,
            diagnostics: diagnostics.clone(),
        }
    })?;

    if *cancel_rx.borrow() {
        trace.record("cancelled_before_spawn", 0);
        finalize_diag(&mut diagnostics, &trace, turn_started, Vec::new());
        return Ok(AgyTurnOutcome {
            session_id: existing_session_id.unwrap_or("").to_string(),
            full_text: String::new(),
            post_tool_text: String::new(),
            cancelled: true,
            diagnostics,
        });
    }

    let mut proc = match AgyRpcProcess::spawn(policy).await {
        Ok(p) => {
            trace.record("init_ok", turn_started.elapsed().as_millis() as u64);
            p
        }
        Err(message) => {
            trace.record("spawn_or_init_err", turn_started.elapsed().as_millis() as u64);
            finalize_diag(&mut diagnostics, &trace, turn_started, Vec::new());
            return Err(AgyTurnError {
                message,
                diagnostics,
            });
        }
    };

    // Resume existing session if provided, else create new
    let (session_id, session_payload) = if let Some(prev_sid) = existing_session_id {
        let resume_res = proc
            .request(
                "session/resume",
                json!({
                    "sessionId": prev_sid,
                    "cwd": validated_cwd.to_string_lossy(),
                    "mcpServers": []
                }),
                Duration::from_secs(60),
            )
            .await;
        match resume_res {
            Ok(val) => {
                trace.record("session_resume_ok", turn_started.elapsed().as_millis() as u64);
                let sid = val
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or(prev_sid)
                    .to_string();
                (sid, val)
            }
            Err(err) if is_missing_session_error(&err) => {
                trace.record(
                    "session_resume_missing_fallback_new",
                    turn_started.elapsed().as_millis() as u64,
                );
                let val = match proc
                    .request(
                        "session/new",
                        json!({
                            "cwd": validated_cwd.to_string_lossy(),
                            "mcpServers": []
                        }),
                        Duration::from_secs(60),
                    )
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        let stderr_tail = proc.snapshot_stderr().await;
                        proc.shutdown().await;
                        trace.record("session_new_err", turn_started.elapsed().as_millis() as u64);
                        finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
                        return Err(AgyTurnError {
                            message: e,
                            diagnostics,
                        });
                    }
                };
                let sid = match val.get("sessionId").and_then(Value::as_str) {
                    Some(s) => s.to_string(),
                    None => {
                        let stderr_tail = proc.snapshot_stderr().await;
                        proc.shutdown().await;
                        finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
                        return Err(AgyTurnError {
                            message: "Antigravity 未返回 sessionId".to_string(),
                            diagnostics,
                        });
                    }
                };
                trace.record("session_new_ok", turn_started.elapsed().as_millis() as u64);
                (sid, val)
            }
            Err(err) => {
                let stderr_tail = proc.snapshot_stderr().await;
                proc.shutdown().await;
                trace.record("session_resume_err", turn_started.elapsed().as_millis() as u64);
                finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
                return Err(AgyTurnError {
                    message: err,
                    diagnostics,
                });
            }
        }
    } else {
        let val = match proc
            .request(
                "session/new",
                json!({
                    "cwd": validated_cwd.to_string_lossy(),
                    "mcpServers": []
                }),
                Duration::from_secs(60),
            )
            .await
        {
            Ok(v) => v,
            Err(e) => {
                let stderr_tail = proc.snapshot_stderr().await;
                proc.shutdown().await;
                trace.record("session_new_err", turn_started.elapsed().as_millis() as u64);
                finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
                return Err(AgyTurnError {
                    message: e,
                    diagnostics,
                });
            }
        };
        let sid = match val.get("sessionId").and_then(Value::as_str) {
            Some(s) => s.to_string(),
            None => {
                let stderr_tail = proc.snapshot_stderr().await;
                proc.shutdown().await;
                finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
                return Err(AgyTurnError {
                    message: "Antigravity 未返回 sessionId".to_string(),
                    diagnostics,
                });
            }
        };
        trace.record("session_new_ok", turn_started.elapsed().as_millis() as u64);
        (sid, val)
    };

    proc.session_cwds
        .lock()
        .await
        .insert(session_id.clone(), validated_cwd);

    // Resolve and select model if models metadata returned
    let (available_models, current_model, _) = parse_session_models(&session_payload);
    if !available_models.is_empty() {
        let runtime_model = match resolve_agy_runtime_model(
            &available_models,
            current_model.as_deref(),
            model_id,
            reasoning_effort,
        ) {
            Ok(m) => m,
            Err(e) => {
                let stderr_tail = proc.snapshot_stderr().await;
                proc.shutdown().await;
                trace.record("resolve_model_err", turn_started.elapsed().as_millis() as u64);
                finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
                return Err(AgyTurnError {
                    message: e,
                    diagnostics,
                });
            }
        };
        diagnostics.runtime_model = Some(runtime_model.clone());
        if let Err(e) = proc
            .request(
                "session/set_model",
                json!({ "sessionId": session_id, "modelId": runtime_model }),
                Duration::from_secs(30),
            )
            .await
        {
            let stderr_tail = proc.snapshot_stderr().await;
            proc.shutdown().await;
            trace.record("set_model_err", turn_started.elapsed().as_millis() as u64);
            finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
            return Err(AgyTurnError {
                message: e,
                diagnostics,
            });
        }
        trace.record(
            format!("set_model:{runtime_model}"),
            turn_started.elapsed().as_millis() as u64,
        );
    }

    // Send `session/prompt` request without blocking update streaming
    let prompt_req_id = proc.next_id;
    proc.next_id += 1;
    let (prompt_tx, mut prompt_rx) = oneshot::channel::<Result<Value, String>>();
    proc.pending.lock().await.insert(prompt_req_id, prompt_tx);

    let prompt_blocks = build_agy_prompt_blocks(prompt_text, images, proc.supports_image_prompt);

    if let Err(e) = proc
        .send_raw(json!({
            "jsonrpc": "2.0",
            "id": prompt_req_id,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "prompt": prompt_blocks
            }
        }))
        .await
    {
        proc.pending.lock().await.remove(&prompt_req_id);
        let stderr_tail = proc.snapshot_stderr().await;
        proc.shutdown().await;
        trace.record("prompt_send_err", turn_started.elapsed().as_millis() as u64);
        finalize_diag(&mut diagnostics, &trace, turn_started, stderr_tail);
        return Err(AgyTurnError {
            message: e,
            diagnostics,
        });
    }
    trace.record("prompt_sent", turn_started.elapsed().as_millis() as u64);

    let idle_limit = match policy {
        AgyPolicy::ManualTask => Duration::from_secs(600),
        AgyPolicy::Chat => Duration::from_secs(300),
        AgyPolicy::TextOnly => Duration::from_secs(360),
    };
    let hard_deadline = Instant::now()
        + match policy {
            AgyPolicy::ManualTask => Duration::from_secs(3600),
            AgyPolicy::Chat => Duration::from_secs(600),
            AgyPolicy::TextOnly => Duration::from_secs(600),
        };
    let mut last_activity = Instant::now();
    let mut last_progress_emit = Instant::now() - Duration::from_secs(10);
    let mut full_text = String::new();
    let mut post_tool_text = String::new();
    let mut cancelled = false;
    let mut timed_out_kind: Option<&'static str> = None;

    let final_result: Result<Value, String> = loop {
        let now = Instant::now();
        let hit_hard = now >= hard_deadline;
        let hit_idle = now.duration_since(last_activity) >= idle_limit;
        if hit_hard || hit_idle {
            let kind = if hit_hard { "hard_deadline" } else { "idle" };
            timed_out_kind = Some(kind);
            trace.record(
                format!("timeout:{kind}"),
                turn_started.elapsed().as_millis() as u64,
            );
            let _ = proc
                .notify("session/cancel", json!({ "sessionId": session_id }))
                .await;
            break Err("Antigravity 响应超时".into());
        }
        let sleep_dur = (idle_limit - now.duration_since(last_activity))
            .min(hard_deadline.saturating_duration_since(now))
            .min(Duration::from_secs(2));

        tokio::select! {
            res = &mut prompt_rx => {
                match res {
                    Ok(inner) => break inner,
                    Err(_) => {
                        trace.record("prompt_rx_closed", turn_started.elapsed().as_millis() as u64);
                        break Err("Antigravity ACP 连接已断开".into());
                    }
                }
            }
            maybe_upd = proc.update_rx.recv() => {
                if let Some((upd_sid, event)) = maybe_upd {
                    if upd_sid == session_id || upd_sid.is_empty() {
                        last_activity = Instant::now();
                        let elapsed_ms = turn_started.elapsed().as_millis() as u64;
                        match event {
                            AgyUpdateEvent::TextChunk(chunk) => {
                                diagnostics.text_chunks += 1;
                                diagnostics.text_chars += chunk.chars().count();
                                trace.record("upd:text", elapsed_ms);
                                full_text.push_str(&chunk);
                                post_tool_text.push_str(&chunk);
                                on_chunk(&chunk);
                                if policy == AgyPolicy::ManualTask && last_progress_emit.elapsed() >= Duration::from_secs(1) {
                                    last_progress_emit = Instant::now();
                                    on_progress("Antigravity 正在生成总结内容...");
                                }
                            }
                            AgyUpdateEvent::ThoughtChunk => {
                                diagnostics.thought_chunks += 1;
                                trace.record("upd:thought", elapsed_ms);
                                if policy == AgyPolicy::ManualTask && last_progress_emit.elapsed() >= Duration::from_secs(2) {
                                    last_progress_emit = Instant::now();
                                    on_progress("Antigravity 正在深度思考...");
                                }
                            }
                            AgyUpdateEvent::ToolCall { kind, name } => {
                                diagnostics.tool_calls += 1;
                                if name.is_empty() {
                                    trace.record(format!("upd:tool:{kind}"), elapsed_ms);
                                } else {
                                    trace.record(format!("upd:tool:{kind}:{name}"), elapsed_ms);
                                }
                                post_tool_text.clear();
                                if policy == AgyPolicy::ManualTask && last_progress_emit.elapsed() >= Duration::from_secs(1) {
                                    last_progress_emit = Instant::now();
                                    let label = match kind.as_str() {
                                        "read" => "正在读取任务原文与规则...",
                                        "search" => "正在检索任务文件...",
                                        "write" | "edit" | "create" => "正在写入批次总结结果...",
                                        "execute" => "正在运行本地校验脚本...",
                                        _ => "正在处理任务文件...",
                                    };
                                    on_progress(label);
                                }
                            }
                            AgyUpdateEvent::Permission { allowed, tool, decision } => {
                                diagnostics.permission_requests += 1;
                                trace.record(
                                    format!("perm:{tool}:allow={allowed}->{decision}"),
                                    elapsed_ms,
                                );
                            }
                            AgyUpdateEvent::Activity { kind } => {
                                diagnostics.other_updates += 1;
                                trace.record(format!("upd:{kind}"), elapsed_ms);
                            }
                        }
                    }
                }
            }
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    cancelled = true;
                    trace.record("user_cancelled", turn_started.elapsed().as_millis() as u64);
                    let _ = proc.notify("session/cancel", json!({ "sessionId": session_id })).await;
                    break Ok(json!({ "stopReason": "cancelled" }));
                }
            }
            _ = tokio::time::sleep(sleep_dur) => {}
        }
    };

    // Drain any buffered chunks before shutting down
    while let Ok((upd_sid, event)) = proc.update_rx.try_recv() {
        if upd_sid == session_id || upd_sid.is_empty() {
            if let AgyUpdateEvent::TextChunk(chunk) = event {
                diagnostics.text_chunks += 1;
                diagnostics.text_chars += chunk.chars().count();
                full_text.push_str(&chunk);
                post_tool_text.push_str(&chunk);
                on_chunk(&chunk);
            }
        }
    }

    let stderr_tail = proc.snapshot_stderr().await;
    proc.shutdown().await;

    match final_result {
        Ok(val) => {
            if let Some(stop_reason) = val.get("stopReason").and_then(Value::as_str) {
                diagnostics.stop_reason = Some(stop_reason.to_string());
                trace.record(
                    format!("prompt_ok:{stop_reason}"),
                    turn_started.elapsed().as_millis() as u64,
                );
                if stop_reason == "cancelled" {
                    cancelled = true;
                }
            } else {
                trace.record("prompt_ok", turn_started.elapsed().as_millis() as u64);
            }
            if full_text.is_empty() {
                if let Some(fallback_text) = extract_acp_prompt_result_text(&val) {
                    diagnostics.text_chars += fallback_text.chars().count();
                    full_text.push_str(&fallback_text);
                    post_tool_text.push_str(&fallback_text);
                    on_chunk(&fallback_text);
                }
            }
            finalize_diag(&mut diagnostics, &trace, last_activity, stderr_tail);
            Ok(AgyTurnOutcome {
                session_id,
                full_text,
                post_tool_text,
                cancelled,
                diagnostics,
            })
        }
        Err(err) => {
            if cancelled {
                finalize_diag(&mut diagnostics, &trace, last_activity, stderr_tail);
                Ok(AgyTurnOutcome {
                    session_id,
                    full_text,
                    post_tool_text,
                    cancelled: true,
                    diagnostics,
                })
            } else {
                diagnostics.timed_out_kind = timed_out_kind.map(String::from);
                finalize_diag(&mut diagnostics, &trace, last_activity, stderr_tail);
                let message = match timed_out_kind {
                    Some(kind) => build_agy_timeout_error(&diagnostics, kind),
                    None => err,
                };
                Err(AgyTurnError {
                    message,
                    diagnostics,
                })
            }
        }
    }
}

/// Executes a single Antigravity ACP turn (either interactive chat or single-conversation summary dispatch).
#[allow(clippy::too_many_arguments)]
pub async fn run_agy_turn<FChunk, FProg>(
    policy: AgyPolicy,
    cwd: &Path,
    existing_session_id: Option<&str>,
    model_id: &str,
    reasoning_effort: &str,
    prompt_text: &str,
    cancel_rx: watch::Receiver<bool>,
    on_chunk: FChunk,
    on_progress: FProg,
) -> Result<AgyTurnOutcome, String>
where
    FChunk: FnMut(&str),
    FProg: FnMut(&str),
{
    run_agy_turn_with_images(
        policy,
        cwd,
        existing_session_id,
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

/// Executes a single Antigravity ACP turn with optional multimodal images.
#[allow(clippy::too_many_arguments)]
pub async fn run_agy_turn_with_images<FChunk, FProg>(
    policy: AgyPolicy,
    cwd: &Path,
    existing_session_id: Option<&str>,
    model_id: &str,
    reasoning_effort: &str,
    prompt_text: &str,
    images: &[ChatTurnImage],
    cancel_rx: watch::Receiver<bool>,
    on_chunk: FChunk,
    on_progress: FProg,
) -> Result<AgyTurnOutcome, String>
where
    FChunk: FnMut(&str),
    FProg: FnMut(&str),
{
    run_agy_turn_with_diagnostics(
        policy,
        cwd,
        existing_session_id,
        model_id,
        reasoning_effort,
        prompt_text,
        images,
        cancel_rx,
        on_chunk,
        on_progress,
    )
    .await
    .map_err(|err| err.message)
}

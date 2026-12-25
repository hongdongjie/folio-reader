//! Nutstore WebDAV client with strict origin/path containment validation,
//! bounded response reads, and immutable temp-PUT + MOVE uploads.

use crate::sync::dpapi::redact_secrets;
use crate::sync::s3::{
    is_folio_immutable_object_filename, normalize_etag, ConditionalJsonDownload,
    RemoteListedObject, RemoteObjectMeta,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE, ETAG, IF_NONE_MATCH};
use reqwest::{Client, Method, Response};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use url::Url;

pub const NUTSTORE_DEFAULT_ENDPOINT: &str = "https://dav.jianguoyun.com/dav/";
pub const REMOTE_FOLDER: &str = "AI阅读卡片";
pub const REMOTE_ROOT_DISPLAY: &str = "/AI阅读卡片";
pub const MAX_PROGRESS_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_STATE_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_DESKTOP_CHATS_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_EXT_MANIFEST_BYTES: usize = 4 * 1024 * 1024;

const CONTROL_TIMEOUT_SECS: u64 = 30;
const UPLOAD_TIMEOUT_SECS: u64 = 180;

#[derive(Debug)]
pub enum DownloadJsonError {
    NetworkOrHttp(String),
    InvalidJson(String),
    TooLarge(String),
}

/// Returns true when a WebDAV error string represents HTTP 401/403 authorization failure.
pub fn is_auth_error_message(msg: &str) -> bool {
    msg.contains("授权失败") || msg.contains("HTTP 401") || msg.contains("HTTP 403")
}

/// Validates WebDAV base URL origin.
/// - Production (`allow_loopback_mock = false`): strictly `https://dav.jianguoyun.com/dav/...`.
/// - Test (`allow_loopback_mock = true`): also permits local loopback HTTP (`127.0.0.1`, `localhost`, `[::1]`).
pub fn validate_base_url(raw: &str, allow_loopback_mock: bool) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("WebDAV 服务地址不能为空。".to_string());
    }
    let normalized = if trimmed.ends_with('/') {
        trimmed.to_string()
    } else {
        format!("{trimmed}/")
    };
    let parsed = Url::parse(&normalized).map_err(|_| "WebDAV 服务地址格式无效。".to_string())?;

    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("WebDAV 服务地址不得包含内嵌凭据、查询参数或片段。".to_string());
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| "WebDAV 服务地址缺少主机名。".to_string())?
        .to_ascii_lowercase();

    let is_nutstore = parsed.scheme() == "https"
        && host == "dav.jianguoyun.com"
        && (parsed.path() == "/dav/" || parsed.path().starts_with("/dav/"));

    let is_loopback_http = allow_loopback_mock
        && parsed.scheme() == "http"
        && matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]");

    if !is_nutstore && !is_loopback_http {
        return Err("WebDAV 地址仅允许官方坚果云 HTTPS 地址（https://dav.jianguoyun.com/dav/）。".to_string());
    }

    Ok(parsed)
}

/// Percent-encodes a single URL path segment (RFC 3986 unreserved characters pass through).
pub fn encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len() * 3);
    for byte in segment.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Decodes percent-encoded UTF-8 sequences for strict path inspection.
pub fn percent_decode_utf8(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("路径包含无效的百分号编码。".to_string());
            }
            let hex_pair = &input[i + 1..i + 3];
            let val = u8::from_str_radix(hex_pair, 16)
                .map_err(|_| "路径包含无效的百分号编码。".to_string())?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "路径不是有效 UTF-8。".to_string())
}

/// Validates and resolves a path strictly contained inside `<base_url>/AI阅读卡片/`.
/// Rejects `..`, `.`, backslashes, leading slashes, percent-encoded traversal, query/fragments,
/// and any attempt to escape the root prefix or origin.
pub fn validate_remote_path(base_url: &Url, relative_under_root: &str) -> Result<Url, String> {
    let encoded_folder = encode_path_segment(REMOTE_FOLDER);
    let root_prefix = format!("{}{}/", base_url.path(), encoded_folder);

    if relative_under_root.is_empty() {
        let mut root_url = base_url.clone();
        root_url.set_path(&root_prefix);
        return Ok(root_url);
    }

    if relative_under_root.starts_with('/')
        || relative_under_root.contains('\\')
        || relative_under_root.contains('\0')
        || relative_under_root.contains('?')
        || relative_under_root.contains('#')
        || relative_under_root.contains("://")
        || relative_under_root.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("同步路径包含非法字符或越界前缀。".to_string());
    }

    let trailing_slash = relative_under_root.ends_with('/');
    let trimmed = relative_under_root.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("同步路径无效。".to_string());
    }

    let mut encoded_segments = Vec::new();
    for raw_segment in trimmed.split('/') {
        if raw_segment.is_empty() || raw_segment == "." || raw_segment == ".." {
            return Err("同步路径不允许包含相对路径或空分段。".to_string());
        }
        // Inspect percent-decoded form to defeat `%2e%2e`, `%2f`, `%5c` traversal bypasses.
        if let Ok(decoded) = percent_decode_utf8(raw_segment) {
            if decoded == "."
                || decoded == ".."
                || decoded.contains('/')
                || decoded.contains('\\')
                || decoded.contains('\0')
            {
                return Err("同步路径包含非法编码穿越字符。".to_string());
            }
        }
        encoded_segments.push(encode_path_segment(raw_segment));
    }

    let mut full_path = format!("{root_prefix}{}", encoded_segments.join("/"));
    if trailing_slash {
        full_path.push('/');
    }

    let mut resolved = base_url.clone();
    resolved.set_path(&full_path);

    // Re-parse and double-verify strict origin & prefix containment.
    let reparsed = Url::parse(resolved.as_str()).map_err(|_| "同步路径解析失败。".to_string())?;
    if reparsed.origin() != base_url.origin()
        || !reparsed.path().starts_with(&root_prefix)
        || reparsed.query().is_some()
        || reparsed.fragment().is_some()
    {
        return Err("同步路径超出允许的根目录范围。".to_string());
    }

    if let Some(segments) = reparsed.path_segments() {
        for seg in segments {
            if seg == "." || seg == ".." {
                return Err("同步路径包含越界分段。".to_string());
            }
        }
    }

    Ok(reparsed)
}

/// Validates a progress document filename (`progress-<device>.json`).
pub fn is_valid_progress_filename(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("progress-") else {
        return false;
    };
    let Some(id_part) = rest.strip_suffix(".json") else {
        return false;
    };
    !id_part.is_empty()
        && id_part.len() <= 80
        && id_part
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Validates a cross-platform sync device identifier (`^[a-zA-Z0-9_-]{4,64}$`).
pub fn is_valid_device_id(id: &str) -> bool {
    id.len() >= 4
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Validates a device state document filename (`state-<deviceId>.json`).
pub fn is_valid_state_filename(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("state-") else {
        return false;
    };
    let Some(id_part) = rest.strip_suffix(".json") else {
        return false;
    };
    is_valid_device_id(id_part)
}

/// Validates an immutable desktop AI chat snapshot filename (`desktop-chats-<md5>-<sha256>.json`).
pub fn is_valid_desktop_chats_filename(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("desktop-chats-") else {
        return false;
    };
    let Some(core) = rest.strip_suffix(".json") else {
        return false;
    };
    let Some((md5_part, sha256_part)) = core.split_once('-') else {
        return false;
    };
    md5_part.len() == 32
        && md5_part
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && sha256_part.len() == 64
        && sha256_part
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn validate_upload_filename(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 200
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.contains('?')
        || name.contains('#')
        || name.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("上传文件名无效。".to_string());
    }
    Ok(())
}

fn parse_entries_from_propfind_xml(
    xml: &str,
    predicate: fn(&str) -> bool,
) -> Vec<RemoteListedObject> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut in_response = false;
    let mut current_field: Option<&'static str> = None;
    let mut cur_href = String::new();
    let mut cur_etag = String::new();
    let mut cur_size = String::new();
    let mut seen = HashSet::new();
    let mut entries = Vec::new();

    let flush_entry = |href: &str,
                       etag: &str,
                       size: &str,
                       seen: &mut HashSet<String>,
                       entries: &mut Vec<RemoteListedObject>| {
        let raw_href = href.trim();
        if raw_href.is_empty() {
            return;
        }
        if let Ok(decoded) = percent_decode_utf8(raw_href) {
            let candidate = decoded
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .unwrap_or("");
            if predicate(candidate) && seen.insert(candidate.to_string()) {
                entries.push(RemoteListedObject {
                    name: candidate.to_string(),
                    etag: normalize_etag(etag),
                    size: size.trim().parse::<u64>().ok(),
                });
            }
        }
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                if local.as_ref().eq_ignore_ascii_case(b"response") {
                    in_response = true;
                    cur_href.clear();
                    cur_etag.clear();
                    cur_size.clear();
                    current_field = None;
                } else if local.as_ref().eq_ignore_ascii_case(b"href") {
                    current_field = Some("href");
                    if !in_response {
                        cur_href.clear();
                    }
                } else if in_response && local.as_ref().eq_ignore_ascii_case(b"getetag") {
                    current_field = Some("etag");
                    cur_etag.clear();
                } else if in_response && local.as_ref().eq_ignore_ascii_case(b"getcontentlength") {
                    current_field = Some("size");
                    cur_size.clear();
                }
            }
            Ok(Event::Text(e)) => {
                if let (Some(field), Ok(t)) = (current_field, e.unescape()) {
                    match field {
                        "href" => cur_href.push_str(&t),
                        "etag" => cur_etag.push_str(&t),
                        "size" => cur_size.push_str(&t),
                        _ => {}
                    }
                }
            }
            Ok(Event::CData(e)) => {
                if let (Some(field), Ok(t)) = (current_field, std::str::from_utf8(e.as_ref())) {
                    match field {
                        "href" => cur_href.push_str(t),
                        "etag" => cur_etag.push_str(t),
                        "size" => cur_size.push_str(t),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                if local.as_ref().eq_ignore_ascii_case(b"response") && in_response {
                    in_response = false;
                    flush_entry(&cur_href, &cur_etag, &cur_size, &mut seen, &mut entries);
                    cur_href.clear();
                    cur_etag.clear();
                    cur_size.clear();
                    current_field = None;
                } else if local.as_ref().eq_ignore_ascii_case(b"href") {
                    if !in_response {
                        flush_entry(&cur_href, "", "", &mut seen, &mut entries);
                        cur_href.clear();
                    }
                    current_field = None;
                } else if local.as_ref().eq_ignore_ascii_case(b"getetag")
                    || local.as_ref().eq_ignore_ascii_case(b"getcontentlength")
                {
                    current_field = None;
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    entries
}

fn parse_files_from_propfind_xml(xml: &str, predicate: fn(&str) -> bool) -> Vec<String> {
    parse_entries_from_propfind_xml(xml, predicate)
        .into_iter()
        .map(|entry| entry.name)
        .collect()
}

/// Extracts unique valid `progress-*.json` filenames from a WebDAV `PROPFIND` XML multistatus response.
pub fn parse_progress_files_from_propfind_xml(xml: &str) -> Vec<String> {
    parse_files_from_propfind_xml(xml, is_valid_progress_filename)
}

/// Extracts unique valid `state-*.json` filenames from a WebDAV `PROPFIND` XML multistatus response.
pub fn parse_state_files_from_propfind_xml(xml: &str) -> Vec<String> {
    parse_files_from_propfind_xml(xml, is_valid_state_filename)
}

pub struct WebDavClient {
    base_url: Url,
    client: Client,
    auth_header: String,
    password_for_redaction: String,
    progress_ready: AtomicBool,
    state_ready: AtomicBool,
}

impl WebDavClient {
    pub fn new_nutstore(username: &str, password: &str) -> Result<Self, String> {
        Self::new_with_base(NUTSTORE_DEFAULT_ENDPOINT, username, password, false)
    }

    pub fn new_with_base(
        base: &str,
        username: &str,
        password: &str,
        allow_loopback_mock: bool,
    ) -> Result<Self, String> {
        let user = username.trim();
        if user.is_empty() || password.is_empty() {
            return Err("请填写坚果云账号和专用应用密码。".to_string());
        }
        let base_url = validate_base_url(base, allow_loopback_mock)?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("初始化 WebDAV 客户端失败: {e}"))?;

        let raw_creds = format!("{user}:{password}");
        let auth_header = format!("Basic {}", STANDARD.encode(raw_creds.as_bytes()));

        Ok(Self {
            base_url,
            client,
            auth_header,
            password_for_redaction: password.to_string(),
            progress_ready: AtomicBool::new(false),
            state_ready: AtomicBool::new(false),
        })
    }

    fn redact(&self, msg: &str) -> String {
        redact_secrets(msg, &[&self.password_for_redaction, &self.auth_header])
    }

    async fn send_request(
        &self,
        url: Url,
        method: Method,
        body: Option<Vec<u8>>,
        extra_headers: HeaderMap,
        timeout_secs: u64,
    ) -> Result<Response, String> {
        if url.origin() != self.base_url.origin() || !url.path().starts_with(self.base_url.path()) {
            return Err("同步路径无效。".to_string());
        }

        let mut req = self
            .client
            .request(method, url)
            .timeout(Duration::from_secs(timeout_secs))
            .header(AUTHORIZATION, &self.auth_header)
            .headers(extra_headers);

        if let Some(bytes) = body {
            req = req.body(bytes);
        }

        let resp = req.send().await.map_err(|e| {
            let msg = if e.is_timeout() {
                "坚果云请求超时，请检查网络连接后重试。".to_string()
            } else {
                format!("无法连接坚果云: {e}")
            };
            self.redact(&msg)
        })?;

        let status = resp.status().as_u16();
        if matches!(status, 401 | 403) {
            return Err("坚果云授权失败，请检查账号和专用应用密码。".to_string());
        }
        if status == 507 {
            return Err("坚果云可用空间或传输额度不足，请检查网盘额度后重试。".to_string());
        }
        if status == 429 {
            return Err("坚果云请求过于频繁，稍后会重试。".to_string());
        }

        Ok(resp)
    }

    /// Verifies connectivity (`PROPFIND Depth: 0`) and ensures `/AI阅读卡片/` exists (`MKCOL`).
    pub async fn connect(&self) -> Result<(), String> {
        let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
        let mut headers = HeaderMap::new();
        headers.insert("Depth", HeaderValue::from_static("0"));

        let check = self
            .send_request(
                self.base_url.clone(),
                propfind,
                None,
                headers,
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let code = check.status().as_u16();
        if !matches!(code, 200 | 207) {
            return Err(format!("无法连接坚果云（HTTP {code}）。"));
        }

        let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?;
        let root_folder_url = validate_remote_path(&self.base_url, "")?;
        let created = self
            .send_request(
                root_folder_url,
                mkcol,
                None,
                HeaderMap::new(),
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let created_code = created.status().as_u16();
        if !matches!(created_code, 200 | 201 | 204 | 405) {
            return Err(format!("无法创建手机阅读目录（HTTP {created_code}）。"));
        }
        Ok(())
    }

    pub async fn ensure_progress_folder(&self) -> Result<(), String> {
        if self.progress_ready.load(Ordering::Acquire) {
            return Ok(());
        }
        let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?;
        let progress_dir = validate_remote_path(&self.base_url, "progress/")?;
        let resp = self
            .send_request(
                progress_dir,
                mkcol,
                None,
                HeaderMap::new(),
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let code = resp.status().as_u16();
        if !matches!(code, 200 | 201 | 204 | 405) {
            return Err(format!("无法创建阅读进度目录（HTTP {code}）。"));
        }
        self.progress_ready.store(true, Ordering::Release);
        Ok(())
    }

    pub async fn ensure_state_folder(&self) -> Result<(), String> {
        if self.state_ready.load(Ordering::Acquire) {
            return Ok(());
        }
        let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?;
        let state_dir = validate_remote_path(&self.base_url, "state/")?;
        let resp = self
            .send_request(
                state_dir,
                mkcol,
                None,
                HeaderMap::new(),
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let code = resp.status().as_u16();
        if !matches!(code, 200 | 201 | 204 | 405) {
            return Err(format!("无法创建同步状态目录（HTTP {code}）。"));
        }
        self.state_ready.store(true, Ordering::Release);
        Ok(())
    }

    /// Uploads a file under `/AI阅读卡片/` (or `/AI阅读卡片/progress/` or `/AI阅读卡片/state/`).
    /// - Mutable files (`library-v2.json`, `folio-ext-v1.json`, `progress-*.json`, `state-*.json`)
    ///   are written directly with `PUT`.
    /// - Immutable content-addressed files (`book-*.epub`, `cards-*.json`, `desktop-chats-*.json`)
    ///   are uploaded to `.<name>.upload` via `PUT` and atomically promoted via `MOVE` (`Overwrite: T`),
    ///   with 409/412 fallback verifying the existing object is byte-identical.
    pub async fn upload(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        validate_upload_filename(name)?;
        let is_progress = is_valid_progress_filename(name);
        let is_state = is_valid_state_filename(name);
        let is_ext_manifest = name == "folio-ext-v1.json";
        let is_desktop_chats = is_valid_desktop_chats_filename(name);

        if is_state && contents.len() > MAX_STATE_RESPONSE_BYTES {
            return Err("同步状态文件超过 4 MB 上限。".to_string());
        }
        if (is_desktop_chats || name.starts_with("desktop-chats-"))
            && contents.len() > MAX_DESKTOP_CHATS_BYTES
        {
            return Err("桌面 AI 对话快照超过 8 MB 上限。".to_string());
        }

        if is_progress {
            self.ensure_progress_folder().await?;
        } else if is_state {
            self.ensure_state_folder().await?;
        }

        let mutable = is_progress || is_state || name == "library-v2.json" || is_ext_manifest;
        let target_rel = if is_progress {
            format!("progress/{name}")
        } else if is_state {
            format!("state/{name}")
        } else {
            name.to_string()
        };
        let target_url = validate_remote_path(&self.base_url, &target_rel)?;

        let content_type = if name.ends_with(".epub") {
            "application/epub+zip"
        } else if name.ends_with(".json") {
            "application/json"
        } else {
            "application/octet-stream"
        };
        let timeout = if name.ends_with(".epub") {
            UPLOAD_TIMEOUT_SECS
        } else {
            CONTROL_TIMEOUT_SECS
        };

        let mut put_headers = HeaderMap::new();
        put_headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));

        if mutable {
            let resp = self
                .send_request(
                    target_url,
                    Method::PUT,
                    Some(contents.to_vec()),
                    put_headers,
                    timeout,
                )
                .await?;
            let code = resp.status().as_u16();
            if !matches!(code, 200 | 201 | 204) {
                return Err(format!("阅读包上传失败（HTTP {code}）。"));
            }
            return Ok(());
        }

        let temp_rel = format!(".{name}.upload");
        let temp_url = validate_remote_path(&self.base_url, &temp_rel)?;

        let uploaded = self
            .send_request(
                temp_url.clone(),
                Method::PUT,
                Some(contents.to_vec()),
                put_headers,
                timeout,
            )
            .await?;
        let upload_code = uploaded.status().as_u16();
        if !matches!(upload_code, 200 | 201 | 204) {
            return Err(format!("阅读包上传失败（HTTP {upload_code}）。"));
        }

        let move_method = Method::from_bytes(b"MOVE").map_err(|e| e.to_string())?;
        let mut move_headers = HeaderMap::new();
        let dest_value = HeaderValue::from_str(target_url.as_str())
            .map_err(|_| "目标 WebDAV 地址无效。".to_string())?;
        move_headers.insert("Destination", dest_value);
        move_headers.insert("Overwrite", HeaderValue::from_static("T"));

        let committed = self
            .send_request(
                temp_url.clone(),
                move_method,
                None,
                move_headers,
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let commit_code = committed.status().as_u16();

        if matches!(commit_code, 200 | 201 | 204) {
            return Ok(());
        }

        // Nutstore/WebDAV may return 409 or 412 when an immutable object already exists.
        if matches!(commit_code, 409 | 412) {
            let existing = self
                .send_request(
                    target_url,
                    Method::GET,
                    None,
                    HeaderMap::new(),
                    timeout,
                )
                .await?;
            if existing.status().as_u16() == 200 {
                let max_check = contents.len().saturating_add(1024);
                if let Ok(existing_bytes) =
                    read_bounded_bytes(existing, max_check, "远端对象大小超出预期。").await
                {
                    if existing_bytes == contents {
                        // Best-effort cleanup of temp file; ignore errors.
                        let _ = self
                            .send_request(
                                temp_url,
                                Method::DELETE,
                                None,
                                HeaderMap::new(),
                                CONTROL_TIMEOUT_SECS,
                            )
                            .await;
                        return Ok(());
                    }
                }
            }
        }

        Err(format!(
            "阅读包更新失败（HTTP {commit_code}），原有版本仍保留。"
        ))
    }

    /// Checks whether a root object exists via `HEAD` (returns `None` on 404/405/501 so uploads fall back cleanly).
    pub async fn object_exists(&self, name: &str) -> Result<Option<RemoteObjectMeta>, String> {
        validate_upload_filename(name)?;
        let url = validate_remote_path(&self.base_url, name)?;
        let resp = self
            .send_request(url, Method::HEAD, None, HeaderMap::new(), CONTROL_TIMEOUT_SECS)
            .await?;
        let code = resp.status().as_u16();
        if matches!(code, 404 | 405 | 501) {
            return Ok(None);
        }
        if code != 200 {
            return Err(format!("查询云端文件失败（HTTP {code}）。"));
        }
        let etag = resp
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .and_then(normalize_etag);
        let size = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());
        Ok(Some(RemoteObjectMeta { etag, size }))
    }

    /// Lists direct Folio immutable files under `/AI阅读卡片/` for orphan snapshot cleanup.
    pub async fn list_root_files(&self) -> Result<Vec<RemoteListedObject>, String> {
        let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
        let mut headers = HeaderMap::new();
        headers.insert("Depth", HeaderValue::from_static("1"));
        let root_dir = validate_remote_path(&self.base_url, "")?;

        let resp = self
            .send_request(root_dir, propfind, None, headers, CONTROL_TIMEOUT_SECS)
            .await?;
        let code = resp.status().as_u16();
        if code == 404 {
            return Ok(Vec::new());
        }
        if code != 207 {
            return Err(format!("读取同步根目录失败（HTTP {code}）。"));
        }
        let bytes = read_bounded_bytes(resp, MAX_STATE_RESPONSE_BYTES, "同步根目录响应过大。").await?;
        let xml = String::from_utf8_lossy(&bytes);
        Ok(parse_entries_from_propfind_xml(
            &xml,
            is_folio_immutable_object_filename,
        ))
    }

    /// Deletes a single orphaned Folio immutable root object (`book-*`, `cards-*`, `desktop-chats-*`).
    pub async fn delete_orphan_root_object(&self, name: &str) -> Result<(), String> {
        if !is_folio_immutable_object_filename(name) {
            return Err("仅允许清理 Folio 历史不可变快照文件。".to_string());
        }
        let url = validate_remote_path(&self.base_url, name)?;
        let resp = self
            .send_request(url, Method::DELETE, None, HeaderMap::new(), CONTROL_TIMEOUT_SECS)
            .await?;
        let code = resp.status().as_u16();
        if matches!(code, 200 | 202 | 204 | 404) {
            return Ok(());
        }
        Err(format!("清理云端旧快照失败（HTTP {code}）。"))
    }

    /// Lists all `progress-*.json` filenames with optional ETag/size under `/AI阅读卡片/progress/`.
    pub async fn progress_files_with_meta(&self) -> Result<Vec<RemoteListedObject>, String> {
        self.ensure_progress_folder().await?;
        let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
        let mut headers = HeaderMap::new();
        headers.insert("Depth", HeaderValue::from_static("1"));
        let progress_dir = validate_remote_path(&self.base_url, "progress/")?;

        let resp = self
            .send_request(
                progress_dir,
                propfind,
                None,
                headers,
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let code = resp.status().as_u16();
        if code != 207 {
            return Err(format!("读取进度目录失败（HTTP {code}）。"));
        }
        let bytes = read_bounded_bytes(resp, MAX_PROGRESS_RESPONSE_BYTES, "进度目录响应过大。").await?;
        let xml = String::from_utf8_lossy(&bytes);
        Ok(parse_entries_from_propfind_xml(
            &xml,
            is_valid_progress_filename,
        ))
    }

    /// Lists all `progress-*.json` filenames under `/AI阅读卡片/progress/`.
    pub async fn progress_files(&self) -> Result<Vec<String>, String> {
        Ok(self
            .progress_files_with_meta()
            .await?
            .into_iter()
            .map(|e| e.name)
            .collect())
    }

    /// Conditionally downloads `/AI阅读卡片/progress/<name>` using optional `If-None-Match`.
    pub async fn download_progress_json_conditional(
        &self,
        name: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalJsonDownload, DownloadJsonError> {
        if !is_valid_progress_filename(name) {
            return Err(DownloadJsonError::NetworkOrHttp("进度文件名无效。".to_string()));
        }
        self.download_json_conditional_at_rel(
            &format!("progress/{name}"),
            if_none_match,
            MAX_PROGRESS_RESPONSE_BYTES,
            "阅读进度文件过大。",
            "读取阅读进度失败",
        )
        .await
    }

    /// Downloads and parses a peer progress JSON file under `/AI阅读卡片/progress/<name>`.
    pub async fn download_progress_json(
        &self,
        name: &str,
    ) -> Result<Option<serde_json::Value>, DownloadJsonError> {
        match self.download_progress_json_conditional(name, None).await? {
            ConditionalJsonDownload::Modified { value, .. } => Ok(Some(value)),
            ConditionalJsonDownload::NotFound | ConditionalJsonDownload::NotModified => Ok(None),
        }
    }

    /// Lists all `state-*.json` entries with optional ETag/size under `/AI阅读卡片/state/`.
    /// Returns `Ok(vec![])` silently when `/AI阅读卡片/state/` does not yet exist (HTTP 404).
    pub async fn state_files_with_meta(&self) -> Result<Vec<RemoteListedObject>, String> {
        let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
        let mut headers = HeaderMap::new();
        headers.insert("Depth", HeaderValue::from_static("1"));
        let state_dir = validate_remote_path(&self.base_url, "state/")?;

        let resp = self
            .send_request(
                state_dir,
                propfind,
                None,
                headers,
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let code = resp.status().as_u16();
        if code == 404 {
            return Ok(Vec::new());
        }
        if code != 207 {
            return Err(format!("读取状态目录失败（HTTP {code}）。"));
        }
        self.state_ready.store(true, Ordering::Release);
        let bytes = read_bounded_bytes(resp, MAX_STATE_RESPONSE_BYTES, "状态目录响应过大。").await?;
        let xml = String::from_utf8_lossy(&bytes);
        Ok(parse_entries_from_propfind_xml(
            &xml,
            is_valid_state_filename,
        ))
    }

    /// Lists all `state-*.json` filenames under `/AI阅读卡片/state/`.
    /// Returns `Ok(vec![])` silently when `/AI阅读卡片/state/` does not yet exist (HTTP 404).
    pub async fn state_files(&self) -> Result<Vec<String>, String> {
        Ok(self
            .state_files_with_meta()
            .await?
            .into_iter()
            .map(|e| e.name)
            .collect())
    }

    async fn download_json_conditional_at_rel(
        &self,
        rel_path: &str,
        if_none_match: Option<&str>,
        max_bytes: usize,
        too_large_msg: &str,
        http_err_prefix: &str,
    ) -> Result<ConditionalJsonDownload, DownloadJsonError> {
        let url = validate_remote_path(&self.base_url, rel_path)
            .map_err(DownloadJsonError::NetworkOrHttp)?;
        let mut headers = HeaderMap::new();
        if let Some(tag) = if_none_match.and_then(normalize_etag) {
            if let Ok(hv) = HeaderValue::from_str(&tag) {
                headers.insert(IF_NONE_MATCH, hv);
            }
        }
        let resp = self
            .send_request(url, Method::GET, None, headers, CONTROL_TIMEOUT_SECS)
            .await
            .map_err(DownloadJsonError::NetworkOrHttp)?;
        let code = resp.status().as_u16();
        if code == 304 {
            return Ok(ConditionalJsonDownload::NotModified);
        }
        if code == 404 {
            return Ok(ConditionalJsonDownload::NotFound);
        }
        if code != 200 {
            return Err(DownloadJsonError::NetworkOrHttp(format!(
                "{http_err_prefix}（HTTP {code}）。"
            )));
        }
        let etag = resp
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .and_then(normalize_etag);
        let bytes = match read_bounded_bytes(resp, max_bytes, too_large_msg).await {
            Ok(b) => b,
            Err(e) if e == too_large_msg => return Err(DownloadJsonError::TooLarge(e)),
            Err(e) => return Err(DownloadJsonError::NetworkOrHttp(e)),
        };
        let text = String::from_utf8(bytes)
            .map_err(|_| DownloadJsonError::InvalidJson("远端 JSON 文件不是有效 UTF-8。".to_string()))?;
        let parsed: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| DownloadJsonError::InvalidJson(format!("解析远端 JSON 失败: {e}")))?;
        Ok(ConditionalJsonDownload::Modified {
            value: parsed,
            etag,
        })
    }

    async fn download_json_at_rel(
        &self,
        rel_path: &str,
        max_bytes: usize,
        too_large_msg: &str,
        http_err_prefix: &str,
    ) -> Result<Option<serde_json::Value>, DownloadJsonError> {
        match self
            .download_json_conditional_at_rel(rel_path, None, max_bytes, too_large_msg, http_err_prefix)
            .await?
        {
            ConditionalJsonDownload::Modified { value, .. } => Ok(Some(value)),
            ConditionalJsonDownload::NotFound | ConditionalJsonDownload::NotModified => Ok(None),
        }
    }

    /// Conditionally downloads `/AI阅读卡片/state/<name>` (<= 4 MB) using optional `If-None-Match`.
    pub async fn download_state_json_conditional(
        &self,
        name: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalJsonDownload, DownloadJsonError> {
        if !is_valid_state_filename(name) {
            return Err(DownloadJsonError::NetworkOrHttp("状态文件名无效。".to_string()));
        }
        self.download_json_conditional_at_rel(
            &format!("state/{name}"),
            if_none_match,
            MAX_STATE_RESPONSE_BYTES,
            "同步状态文件超过 4 MB 上限。",
            "读取同步状态失败",
        )
        .await
    }

    /// Downloads and parses `/AI阅读卡片/state/<name>` (<= 4 MB). Returns `Ok(None)` on 404.
    pub async fn download_state_json(
        &self,
        name: &str,
    ) -> Result<Option<serde_json::Value>, DownloadJsonError> {
        match self.download_state_json_conditional(name, None).await? {
            ConditionalJsonDownload::Modified { value, .. } => Ok(Some(value)),
            ConditionalJsonDownload::NotFound | ConditionalJsonDownload::NotModified => Ok(None),
        }
    }

    /// Directly PUTs `/AI阅读卡片/state/<name>` (<= 4 MB), ensuring `state/` exists via `MKCOL`.
    pub async fn upload_state_json(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        if !is_valid_state_filename(name) {
            return Err("状态文件名无效。".to_string());
        }
        self.upload(name, contents).await
    }

    /// Downloads and parses `/AI阅读卡片/folio-ext-v1.json`. Returns `Ok(None)` on 404.
    pub async fn download_ext_manifest_json(
        &self,
    ) -> Result<Option<serde_json::Value>, DownloadJsonError> {
        self.download_json_at_rel(
            "folio-ext-v1.json",
            MAX_EXT_MANIFEST_BYTES,
            "扩展索引文件过大。",
            "读取扩展索引失败",
        )
        .await
    }

    /// Directly PUTs `/AI阅读卡片/folio-ext-v1.json`.
    pub async fn upload_ext_manifest_json(&self, contents: &[u8]) -> Result<(), String> {
        self.upload("folio-ext-v1.json", contents).await
    }

    /// Uploads an immutable `/AI阅读卡片/desktop-chats-<md5>-<sha256>.json` (<= 8 MB) via `.upload` PUT + MOVE.
    pub async fn upload_desktop_chats(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        if !is_valid_desktop_chats_filename(name) {
            return Err("桌面 AI 对话快照文件名无效。".to_string());
        }
        if contents.len() > MAX_DESKTOP_CHATS_BYTES {
            return Err("桌面 AI 对话快照超过 8 MB 上限。".to_string());
        }
        self.upload(name, contents).await
    }

    /// Downloads and parses `/AI阅读卡片/desktop-chats-<md5>-<sha256>.json` (<= 8 MB). Returns `Ok(None)` on 404.
    pub async fn download_desktop_chats_json(
        &self,
        name: &str,
    ) -> Result<Option<serde_json::Value>, DownloadJsonError> {
        if !is_valid_desktop_chats_filename(name) {
            return Err(DownloadJsonError::NetworkOrHttp(
                "桌面 AI 对话快照文件名无效。".to_string(),
            ));
        }
        self.download_json_at_rel(
            name,
            MAX_DESKTOP_CHATS_BYTES,
            "桌面 AI 对话快照超过 8 MB 上限。",
            "读取桌面 AI 对话快照失败",
        )
        .await
    }
}

async fn read_bounded_bytes(
    mut response: Response,
    max_bytes: usize,
    too_large_msg: &str,
) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length() {
        if len as usize > max_bytes {
            return Err(too_large_msg.to_string());
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("读取远端响应失败: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(too_large_msg.to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

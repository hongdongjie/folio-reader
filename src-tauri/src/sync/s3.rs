//! Universal S3-compatible object storage client (Qiniu Kodo, Cloudflare R2, Aliyun OSS,
//! Tencent COS, MinIO, AWS S3) using pure-Rust AWS Signature Version 4 (HMAC-SHA256),
//! strict path-style containment, ETag conditional GET, and bounded response reads.

use crate::sync::dpapi::redact_secrets;
use crate::sync::webdav::{
    is_valid_desktop_chats_filename, is_valid_progress_filename, is_valid_state_filename,
    validate_upload_filename, DownloadJsonError, MAX_DESKTOP_CHATS_BYTES, MAX_EXT_MANIFEST_BYTES,
    MAX_PROGRESS_RESPONSE_BYTES, MAX_STATE_RESPONSE_BYTES,
};
use chrono::{DateTime, Utc};
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE, ETAG, IF_NONE_MATCH};
use reqwest::{Client, Method, Response};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::time::Duration;
use url::Url;

pub const DEFAULT_S3_PREFIX: &str = "folio-sync";
pub const DEFAULT_QINIU_REGION: &str = "cn-east-1";
pub const DEFAULT_QINIU_ENDPOINT: &str = "https://s3.cn-east-1.qiniucs.com";

const CONTROL_TIMEOUT_SECS: u64 = 30;
const UPLOAD_TIMEOUT_SECS: u64 = 180;
const MAX_LIST_PAGES: usize = 100;
const MAX_LIST_XML_BYTES: usize = 8 * 1024 * 1024;

const BLOCKED_INTERNAL_HOSTS: &[&str] = &[
    "cloudcode-pa.googleapis.com",
    "daily-cloudcode-pa.googleapis.com",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteObjectMeta {
    pub etag: Option<String>,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteListedObject {
    pub name: String,
    pub etag: Option<String>,
    pub size: Option<u64>,
}

#[derive(Debug)]
pub enum ConditionalJsonDownload {
    NotModified,
    NotFound,
    Modified {
        value: serde_json::Value,
        etag: Option<String>,
    },
}

/// Normalizes an HTTP/S3/WebDAV ETag into a consistent quoted token for comparison & `If-None-Match`.
pub fn normalize_etag(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    if trimmed.starts_with("W/\"") && trimmed.ends_with('"') {
        return Some(trimmed.to_string());
    }
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        return Some(trimmed.to_string());
    }
    let unquoted = trimmed.trim_matches('"');
    if unquoted.is_empty() {
        return None;
    }
    Some(format!("\"{unquoted}\""))
}

/// Returns true strictly for Folio-owned immutable content-addressed root objects
/// (`book-<md5>-<sha256>.epub`, `cards-<md5>-<sha256>.json`, `desktop-chats-<md5>-<sha256>.json`).
/// Used as a safety guardrail so orphan garbage collection can never delete manifests,
/// progress/state files, or unrelated user files.
pub fn is_folio_immutable_object_filename(name: &str) -> bool {
    if is_valid_desktop_chats_filename(name) {
        return true;
    }
    if let Some(rest) = name.strip_prefix("book-") {
        if let Some(core) = rest.strip_suffix(".epub") {
            return is_md5_dash_sha256(core);
        }
    }
    if let Some(rest) = name.strip_prefix("cards-") {
        if let Some(core) = rest.strip_suffix(".json") {
            return is_md5_dash_sha256(core);
        }
    }
    false
}

fn is_md5_dash_sha256(core: &str) -> bool {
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

fn is_private_or_local_host(host: &str) -> bool {
    let h = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if matches!(h.as_str(), "localhost" | "127.0.0.1" | "::1" | "0:0:0:0:0:0:0:1") {
        return true;
    }
    if h.ends_with(".local") || h.ends_with(".lan") || h.ends_with(".home.arpa") {
        return true;
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() == 4 {
        if let (Ok(a), Ok(b), Ok(_c), Ok(_d)) = (
            parts[0].parse::<u8>(),
            parts[1].parse::<u8>(),
            parts[2].parse::<u8>(),
            parts[3].parse::<u8>(),
        ) {
            return a == 127
                || a == 10
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168);
        }
    }
    false
}

pub fn validate_s3_endpoint(raw: &str, allow_private_http: bool) -> Result<Url, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("请填写 S3 服务地址（Endpoint）。".to_string());
    }
    if trimmed.len() > 512
        || trimmed.contains('\\')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("S3 服务地址格式无效。".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "S3 服务地址不是有效的 URL。".to_string())?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("S3 服务地址不能包含凭据、查询参数或锚点。".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "S3 服务地址缺少主机名。".to_string())?
        .to_ascii_lowercase();
    if BLOCKED_INTERNAL_HOSTS.contains(&host.as_str()) {
        return Err("禁止连接受限内部服务地址。".to_string());
    }
    if parsed.path().contains("..") || parsed.path().contains("//") {
        return Err("S3 服务地址路径不合法。".to_string());
    }
    match parsed.scheme() {
        "https" => {}
        "http" => {
            if !allow_private_http || !is_private_or_local_host(&host) {
                return Err("公网 S3 服务地址必须使用 HTTPS，仅本机或局域网允许 HTTP。".to_string());
            }
        }
        _ => return Err("S3 服务地址仅支持 HTTPS 或局域网 HTTP 协议。".to_string()),
    }
    Ok(parsed)
}

pub fn validate_s3_region(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Err("请填写 S3 区域（Region，如 cn-east-1 或 auto）。".to_string());
    }
    if trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("S3 区域格式无效（仅支持小写字母、数字和连字符，如 cn-east-1）。".to_string());
    }
    Ok(trimmed)
}

pub fn validate_s3_bucket(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请填写 S3 空间名称（Bucket）。".to_string());
    }
    if trimmed.len() > 63
        || trimmed.contains("..")
        || !trimmed.as_bytes()[0].is_ascii_alphanumeric()
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("S3 空间名称格式无效。".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_s3_prefix(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok(DEFAULT_S3_PREFIX.to_string());
    }
    if trimmed.len() > 128
        || trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains('%')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("同步目录前缀包含非法字符。".to_string());
    }
    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.len() > 4 {
        return Err("同步目录前缀层级不能超过 4 层。".to_string());
    }
    for seg in &segments {
        if seg.is_empty() || *seg == "." || *seg == ".." || seg.contains("..") {
            return Err("同步目录前缀不能包含空分段或相对路径。".to_string());
        }
    }
    Ok(segments.join("/"))
}

pub fn validate_s3_access_key_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请填写 AccessKey（AK）。".to_string());
    }
    if trimmed.len() > 256 || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("AccessKey 格式无效。".to_string());
    }
    Ok(trimmed.to_string())
}

// =============================================================================
// Pure-Rust RFC 2104 HMAC-SHA256 & AWS Signature Version 4
// =============================================================================

pub fn sha256_bytes_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut k_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let mut h = Sha256::new();
        h.update(key);
        let digest = h.finalize();
        k_block[..32].copy_from_slice(&digest);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

/// AWS SigV4 RFC 3986 percent-encoding (uppercase hex, space -> `%20`, optional slash encoding).
pub fn aws_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for &b in input.as_bytes() {
        let is_unreserved =
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~');
        if is_unreserved || (!encode_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SigV4Output {
    pub authorization: String,
    pub amz_date: String,
    pub payload_sha256: String,
    pub canonical_query: String,
}

/// Computes AWS Signature Version 4 headers for an S3 request.
#[allow(clippy::too_many_arguments)]
pub fn sign_s3_v4(
    method: &str,
    canonical_uri: &str,
    query_params: &[(&str, &str)],
    host_header: &str,
    extra_signed_headers: &[(&str, &str)],
    payload: &[u8],
    access_key_id: &str,
    secret_access_key: &str,
    region: &str,
    now: DateTime<Utc>,
) -> SigV4Output {
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let payload_sha256 = sha256_bytes_hex(payload);

    let mut encoded_params: Vec<(String, String)> = query_params
        .iter()
        .map(|(k, v)| (aws_uri_encode(k, true), aws_uri_encode(v, true)))
        .collect();
    encoded_params.sort();
    let canonical_query = encoded_params
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");

    let mut headers_map: BTreeMap<String, String> = BTreeMap::new();
    headers_map.insert("host".to_string(), host_header.trim().to_string());
    headers_map.insert("x-amz-content-sha256".to_string(), payload_sha256.clone());
    headers_map.insert("x-amz-date".to_string(), amz_date.clone());
    for (name, val) in extra_signed_headers {
        let lower = name.trim().to_ascii_lowercase();
        let clean_val = val.split_whitespace().collect::<Vec<_>>().join(" ");
        if !lower.is_empty() && !clean_val.is_empty() {
            headers_map.insert(lower, clean_val);
        }
    }

    let mut canonical_headers = String::new();
    for (k, v) in &headers_map {
        canonical_headers.push_str(k);
        canonical_headers.push(':');
        canonical_headers.push_str(v);
        canonical_headers.push('\n');
    }
    let signed_headers = headers_map
        .keys()
        .cloned()
        .collect::<Vec<_>>()
        .join(";");

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_sha256}"
    );
    let credential_scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        sha256_bytes_hex(canonical_request.as_bytes())
    );

    let mut k_secret = Vec::with_capacity(4 + secret_access_key.len());
    k_secret.extend_from_slice(b"AWS4");
    k_secret.extend_from_slice(secret_access_key.as_bytes());
    let k_date = hmac_sha256(&k_secret, date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );

    SigV4Output {
        authorization,
        amz_date,
        payload_sha256,
        canonical_query,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedS3ListPage {
    pub objects: Vec<RemoteListedObject>,
    pub is_truncated: bool,
    pub next_continuation_token: Option<String>,
}

/// Parses an S3 `ListObjectsV2` XML response and returns objects directly under `strip_prefix`.
pub fn parse_s3_list_objects_v2_xml(xml: &str, strip_prefix: &str) -> ParsedS3ListPage {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut in_contents = false;
    let mut current_tag = String::new();
    let mut cur_key = String::new();
    let mut cur_etag = String::new();
    let mut cur_size = String::new();

    let mut is_truncated = false;
    let mut next_token: Option<String> = None;
    let mut objects = Vec::new();
    let mut seen = HashSet::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                if local.eq_ignore_ascii_case("Contents") {
                    in_contents = true;
                    cur_key.clear();
                    cur_etag.clear();
                    cur_size.clear();
                } else {
                    current_tag = local;
                }
            }
            Ok(Event::Text(e)) => {
                if let Ok(t) = e.unescape() {
                    if in_contents {
                        if current_tag.eq_ignore_ascii_case("Key") {
                            cur_key.push_str(&t);
                        } else if current_tag.eq_ignore_ascii_case("ETag") {
                            cur_etag.push_str(&t);
                        } else if current_tag.eq_ignore_ascii_case("Size") {
                            cur_size.push_str(&t);
                        }
                    } else if current_tag.eq_ignore_ascii_case("IsTruncated") {
                        is_truncated = t.trim().eq_ignore_ascii_case("true");
                    } else if current_tag.eq_ignore_ascii_case("NextContinuationToken") {
                        let tok = t.trim();
                        if !tok.is_empty() {
                            next_token = Some(tok.to_string());
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                if local.eq_ignore_ascii_case("Contents") && in_contents {
                    in_contents = false;
                    let key_trimmed = cur_key.trim();
                    if let Some(rel) = key_trimmed.strip_prefix(strip_prefix) {
                        if !rel.is_empty() && !rel.contains('/') && seen.insert(rel.to_string()) {
                            objects.push(RemoteListedObject {
                                name: rel.to_string(),
                                etag: normalize_etag(&cur_etag),
                                size: cur_size.trim().parse::<u64>().ok(),
                            });
                        }
                    }
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    ParsedS3ListPage {
        objects,
        is_truncated,
        next_continuation_token: next_token,
    }
}

fn format_host_header(url: &Url) -> Result<String, String> {
    let host = url
        .host_str()
        .ok_or_else(|| "S3 服务地址缺少主机名。".to_string())?;
    let default_port = match url.scheme() {
        "https" => Some(443),
        "http" => Some(80),
        _ => None,
    };
    match url.port() {
        Some(port) if Some(port) != default_port => Ok(format!("{host}:{port}")),
        _ => Ok(host.to_string()),
    }
}

pub struct S3Client {
    endpoint_url: Url,
    host_header: String,
    base_path: String,
    region: String,
    bucket: String,
    prefix: String,
    access_key_id: String,
    secret_access_key: String,
    client: Client,
}

impl S3Client {
    pub fn new(
        endpoint: &str,
        region: &str,
        bucket: &str,
        prefix: &str,
        access_key_id: &str,
        secret_access_key: &str,
    ) -> Result<Self, String> {
        let endpoint_url = validate_s3_endpoint(endpoint, true)?;
        let region = validate_s3_region(region)?;
        let bucket = validate_s3_bucket(bucket)?;
        let prefix = validate_s3_prefix(prefix)?;
        let access_key_id = validate_s3_access_key_id(access_key_id)?;
        if secret_access_key.is_empty() || secret_access_key.len() > 512 {
            return Err("请填写有效的 SecretKey（SK）。".to_string());
        }
        let host_header = format_host_header(&endpoint_url)?;
        let base_path = endpoint_url.path().trim_end_matches('/').to_string();

        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("初始化 S3 客户端失败: {e}"))?;

        Ok(Self {
            endpoint_url,
            host_header,
            base_path,
            region,
            bucket,
            prefix,
            access_key_id,
            secret_access_key: secret_access_key.to_string(),
            client,
        })
    }

    fn redact(&self, msg: &str) -> String {
        redact_secrets(msg, &[&self.secret_access_key])
    }

    fn key_for_rel(&self, rel: &str) -> Result<String, String> {
        let trimmed = rel.trim_start_matches('/');
        if trimmed.is_empty()
            || trimmed.contains("..")
            || trimmed.contains('\\')
            || trimmed.contains('?')
            || trimmed.contains('#')
            || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            return Err("S3 对象路径无效。".to_string());
        }
        Ok(format!("{}/{trimmed}", self.prefix))
    }

    fn canonical_bucket_uri(&self) -> String {
        if self.base_path.is_empty() {
            format!("/{}", aws_uri_encode(&self.bucket, true))
        } else {
            format!(
                "{}/{}",
                aws_uri_encode(&self.base_path, false),
                aws_uri_encode(&self.bucket, true)
            )
        }
    }

    fn canonical_object_uri(&self, object_key: &str) -> String {
        let encoded_key = object_key
            .split('/')
            .map(|seg| aws_uri_encode(seg, true))
            .collect::<Vec<_>>()
            .join("/");
        format!("{}/{encoded_key}", self.canonical_bucket_uri())
    }

    async fn send_signed(
        &self,
        method: Method,
        canonical_uri: &str,
        query_params: &[(&str, &str)],
        extra_headers: &[(&str, &str)],
        payload: &[u8],
        timeout_secs: u64,
    ) -> Result<Response, String> {
        let sig = sign_s3_v4(
            method.as_str(),
            canonical_uri,
            query_params,
            &self.host_header,
            extra_headers,
            payload,
            &self.access_key_id,
            &self.secret_access_key,
            &self.region,
            Utc::now(),
        );

        let origin = format!(
            "{}://{}",
            self.endpoint_url.scheme(),
            self.host_header
        );
        let full_url = if sig.canonical_query.is_empty() {
            format!("{origin}{canonical_uri}")
        } else {
            format!("{origin}{canonical_uri}?{}", sig.canonical_query)
        };
        let parsed = Url::parse(&full_url).map_err(|_| "构造 S3 请求地址失败。".to_string())?;
        if parsed.origin() != self.endpoint_url.origin() {
            return Err("S3 请求地址超出允许范围。".to_string());
        }

        let mut header_map = HeaderMap::new();
        header_map.insert(
            HeaderName::from_static("x-amz-content-sha256"),
            HeaderValue::from_str(&sig.payload_sha256).map_err(|_| "签名头构造失败。".to_string())?,
        );
        header_map.insert(
            HeaderName::from_static("x-amz-date"),
            HeaderValue::from_str(&sig.amz_date).map_err(|_| "日期头构造失败。".to_string())?,
        );
        header_map.insert(
            reqwest::header::AUTHORIZATION,
            HeaderValue::from_str(&sig.authorization).map_err(|_| "认证头构造失败。".to_string())?,
        );
        for (name, val) in extra_headers {
            let hname = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| "附加请求头名称无效。".to_string())?;
            let hval = HeaderValue::from_str(val)
                .map_err(|_| "附加请求头值无效。".to_string())?;
            header_map.insert(hname, hval);
        }

        let mut req = self
            .client
            .request(method, parsed)
            .timeout(Duration::from_secs(timeout_secs))
            .headers(header_map);
        if !payload.is_empty() {
            req = req.body(payload.to_vec());
        }

        let resp = req.send().await.map_err(|e| {
            let msg = if e.is_timeout() {
                "对象存储请求超时，请检查网络连接后重试。".to_string()
            } else {
                format!("无法连接对象存储服务: {e}")
            };
            self.redact(&msg)
        })?;

        let status = resp.status().as_u16();
        if matches!(status, 401 | 403) {
            return Err(
                "对象存储授权失败，请检查 AccessKey、SecretKey、区域与空间权限。".to_string(),
            );
        }
        if status == 429 || status == 503 {
            return Err("对象存储请求过于频繁或服务繁忙，稍后会重试。".to_string());
        }
        if status == 507 {
            return Err("对象存储空间额度不足，请检查云端容量。".to_string());
        }
        Ok(resp)
    }

    /// Probes credentials, region, endpoint, and bucket existence with a single 1-key `ListObjectsV2`.
    pub async fn connect(&self) -> Result<(), String> {
        let prefix_with_slash = format!("{}/", self.prefix);
        let uri = self.canonical_bucket_uri();
        let resp = self
            .send_signed(
                Method::GET,
                &uri,
                &[
                    ("list-type", "2"),
                    ("max-keys", "1"),
                    ("prefix", &prefix_with_slash),
                ],
                &[],
                &[],
                CONTROL_TIMEOUT_SECS,
            )
            .await?;
        let code = resp.status().as_u16();
        if code == 404 {
            return Err("找不到对应的 S3 存储空间，请核对空间名称（Bucket）与所属区域。".to_string());
        }
        if code != 200 {
            return Err(format!("无法连接对象存储空间（HTTP {code}）。"));
        }
        Ok(())
    }

    /// Checks whether a root object exists via `HEAD`, returning its ETag and Content-Length.
    pub async fn object_exists(&self, rel_path: &str) -> Result<Option<RemoteObjectMeta>, String> {
        let key = self.key_for_rel(rel_path)?;
        let uri = self.canonical_object_uri(&key);
        let resp = self
            .send_signed(Method::HEAD, &uri, &[], &[], &[], CONTROL_TIMEOUT_SECS)
            .await?;
        let code = resp.status().as_u16();
        if code == 404 {
            return Ok(None);
        }
        if code != 200 {
            return Err(format!("查询云端对象失败（HTTP {code}）。"));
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

    /// Uploads a file atomically via S3 `PUT`.
    pub async fn upload(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        validate_upload_filename(name)?;
        let is_progress = is_valid_progress_filename(name);
        let is_state = is_valid_state_filename(name);
        let is_desktop_chats = is_valid_desktop_chats_filename(name);

        if is_state && contents.len() > MAX_STATE_RESPONSE_BYTES {
            return Err("同步状态文件超过 4 MB 上限。".to_string());
        }
        if (is_desktop_chats || name.starts_with("desktop-chats-"))
            && contents.len() > MAX_DESKTOP_CHATS_BYTES
        {
            return Err("桌面 AI 对话快照超过 8 MB 上限。".to_string());
        }

        let rel = if is_progress {
            format!("progress/{name}")
        } else if is_state {
            format!("state/{name}")
        } else {
            name.to_string()
        };
        let key = self.key_for_rel(&rel)?;
        let uri = self.canonical_object_uri(&key);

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

        let resp = self
            .send_signed(
                Method::PUT,
                &uri,
                &[],
                &[(CONTENT_TYPE.as_str(), content_type)],
                contents,
                timeout,
            )
            .await?;
        let code = resp.status().as_u16();
        if !matches!(code, 200 | 201 | 204) {
            return Err(format!("上传对象失败（HTTP {code}）。"));
        }
        Ok(())
    }

    async fn list_direct_children(&self, sub_dir: &str) -> Result<Vec<RemoteListedObject>, String> {
        let list_prefix = if sub_dir.is_empty() {
            format!("{}/", self.prefix)
        } else {
            format!("{}/{}/", self.prefix, sub_dir.trim_matches('/'))
        };
        let uri = self.canonical_bucket_uri();
        let mut all = Vec::new();
        let mut seen = HashSet::new();
        let mut continuation_token: Option<String> = None;

        for _ in 0..MAX_LIST_PAGES {
            let mut query: Vec<(&str, &str)> = vec![
                ("delimiter", "/"),
                ("list-type", "2"),
                ("prefix", &list_prefix),
            ];
            if let Some(ref tok) = continuation_token {
                query.push(("continuation-token", tok.as_str()));
            }
            let resp = self
                .send_signed(Method::GET, &uri, &query, &[], &[], CONTROL_TIMEOUT_SECS)
                .await?;
            let code = resp.status().as_u16();
            if code == 404 {
                return Ok(Vec::new());
            }
            if code != 200 {
                return Err(format!("列举对象存储目录失败（HTTP {code}）。"));
            }
            let bytes = read_bounded_bytes(resp, MAX_LIST_XML_BYTES, "对象存储目录列表过大。").await?;
            let xml = String::from_utf8_lossy(&bytes);
            let page = parse_s3_list_objects_v2_xml(&xml, &list_prefix);
            for obj in page.objects {
                if seen.insert(obj.name.clone()) {
                    all.push(obj);
                }
            }
            if !page.is_truncated {
                break;
            }
            match page.next_continuation_token {
                Some(tok) if !tok.is_empty() => continuation_token = Some(tok),
                _ => break,
            }
        }

        Ok(all)
    }

    pub async fn list_root_files(&self) -> Result<Vec<RemoteListedObject>, String> {
        self.list_direct_children("").await
    }

    pub async fn progress_files_with_meta(&self) -> Result<Vec<RemoteListedObject>, String> {
        let items = self.list_direct_children("progress").await?;
        Ok(items
            .into_iter()
            .filter(|o| is_valid_progress_filename(&o.name))
            .collect())
    }

    pub async fn state_files_with_meta(&self) -> Result<Vec<RemoteListedObject>, String> {
        let items = self.list_direct_children("state").await?;
        Ok(items
            .into_iter()
            .filter(|o| is_valid_state_filename(&o.name))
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
        let key = self
            .key_for_rel(rel_path)
            .map_err(DownloadJsonError::NetworkOrHttp)?;
        let uri = self.canonical_object_uri(&key);

        let normalized_inm = if_none_match.and_then(normalize_etag);
        let extra: Vec<(&str, &str)> = match normalized_inm.as_deref() {
            Some(tag) => vec![(IF_NONE_MATCH.as_str(), tag)],
            None => Vec::new(),
        };

        let resp = self
            .send_signed(Method::GET, &uri, &[], &extra, &[], CONTROL_TIMEOUT_SECS)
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
        let value: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| DownloadJsonError::InvalidJson(format!("解析远端 JSON 失败: {e}")))?;
        Ok(ConditionalJsonDownload::Modified { value, etag })
    }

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

    pub async fn upload_state_json(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        if !is_valid_state_filename(name) {
            return Err("状态文件名无效。".to_string());
        }
        self.upload(name, contents).await
    }

    pub async fn upload_ext_manifest_json(&self, contents: &[u8]) -> Result<(), String> {
        if contents.len() > MAX_EXT_MANIFEST_BYTES {
            return Err("扩展索引文件超过 4 MB 上限。".to_string());
        }
        self.upload("folio-ext-v1.json", contents).await
    }

    pub async fn upload_desktop_chats(&self, name: &str, contents: &[u8]) -> Result<(), String> {
        if !is_valid_desktop_chats_filename(name) {
            return Err("桌面 AI 对话快照文件名无效。".to_string());
        }
        if contents.len() > MAX_DESKTOP_CHATS_BYTES {
            return Err("桌面 AI 对话快照超过 8 MB 上限。".to_string());
        }
        self.upload(name, contents).await
    }

    /// Deletes a single orphaned Folio immutable root object (`book-*`, `cards-*`, `desktop-chats-*`).
    pub async fn delete_orphan_root_object(&self, name: &str) -> Result<(), String> {
        if !is_folio_immutable_object_filename(name) {
            return Err("仅允许清理 Folio 历史不可变快照文件。".to_string());
        }
        let key = self.key_for_rel(name)?;
        let uri = self.canonical_object_uri(&key);
        let resp = self
            .send_signed(Method::DELETE, &uri, &[], &[], &[], CONTROL_TIMEOUT_SECS)
            .await?;
        let code = resp.status().as_u16();
        if matches!(code, 200 | 202 | 204 | 404) {
            return Ok(());
        }
        Err(format!("清理云端旧快照失败（HTTP {code}）。"))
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

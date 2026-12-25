//! Windows DPAPI secret protection and log/error redaction helpers.
//!
//! All sensitive credentials (Nutstore WebDAV app password, SiYuan API token)
//! are encrypted with `CryptProtectData` bound to the current Windows user and
//! stored strictly as `dpapi:<base64>` blobs. Plaintext secrets are never written
//! to SQLite, disk files, or error/log strings.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const DPAPI_PREFIX: &str = "dpapi:";
const SECRETS_DIR_NAME: &str = "secrets";

#[cfg(windows)]
pub fn protect_bytes(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let cb_data = u32::try_from(plaintext.len())
        .map_err(|_| "敏感凭证长度超出 Windows DPAPI 限制。".to_string())?;
    let mut empty_sentinel: u8 = 0;
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: cb_data,
        pbData: if plaintext.is_empty() {
            &mut empty_sentinel as *mut u8
        } else {
            plaintext.as_ptr() as *mut u8
        },
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    // SAFETY: `in_blob` points to valid memory for `cbData` bytes (or sentinel when 0);
    // `out_blob` is initialized and freed via `LocalFree` if allocated by Win32.
    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };

    if ok == 0 {
        let code = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or_default();
        return Err(format!("Windows DPAPI 加密失败（错误码 {code}）。"));
    }

    let result = if out_blob.pbData.is_null() || out_blob.cbData == 0 {
        Vec::new()
    } else {
        // SAFETY: Win32 returned success and allocated `cbData` readable bytes at `pbData`.
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec() }
    };

    if !out_blob.pbData.is_null() {
        // SAFETY: `out_blob.pbData` was allocated by `CryptProtectData` and must be freed with `LocalFree`.
        unsafe {
            LocalFree(out_blob.pbData as _);
        }
    }

    Ok(result)
}

#[cfg(not(windows))]
pub fn protect_bytes(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
    Err("Windows DPAPI 仅支持 Windows 平台。".to_string())
}

#[cfg(windows)]
pub fn unprotect_bytes(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if ciphertext.is_empty() {
        return Err("DPAPI 密文为空。".to_string());
    }
    let cb_data = u32::try_from(ciphertext.len())
        .map_err(|_| "DPAPI 密文长度无效。".to_string())?;
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: cb_data,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    // SAFETY: `in_blob` points to valid `ciphertext` bytes; `out_blob` is freed via `LocalFree`.
    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };

    if ok == 0 {
        let code = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or_default();
        return Err(format!("Windows DPAPI 解密失败（错误码 {code}）。"));
    }

    let result = if out_blob.pbData.is_null() || out_blob.cbData == 0 {
        Vec::new()
    } else {
        // SAFETY: Win32 returned success and allocated `cbData` readable bytes at `pbData`.
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec() }
    };

    if !out_blob.pbData.is_null() {
        // SAFETY: `out_blob.pbData` was allocated by `CryptUnprotectData` and must be freed with `LocalFree`.
        unsafe {
            LocalFree(out_blob.pbData as _);
        }
    }

    Ok(result)
}

#[cfg(not(windows))]
pub fn unprotect_bytes(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    Err("Windows DPAPI 仅支持 Windows 平台。".to_string())
}

/// Encrypts a UTF-8 secret into a `dpapi:<base64>` string.
pub fn protect_secret(plaintext: &str) -> Result<String, String> {
    let protected = protect_bytes(plaintext.as_bytes())?;
    Ok(format!("{DPAPI_PREFIX}{}", STANDARD.encode(protected)))
}

/// Decrypts a `dpapi:<base64>` string back into UTF-8 plaintext.
/// Explicitly rejects plaintext strings lacking the `dpapi:` prefix.
pub fn unprotect_secret(blob: &str) -> Result<String, String> {
    let trimmed = blob.trim();
    let encoded = trimmed
        .strip_prefix(DPAPI_PREFIX)
        .ok_or_else(|| "凭证格式无效，拒绝读取未加密内容。".to_string())?;
    let ciphertext = STANDARD
        .decode(encoded)
        .map_err(|_| "凭证密文解码失败。".to_string())?;
    let plaintext = unprotect_bytes(&ciphertext)?;
    String::from_utf8(plaintext).map_err(|_| "解密后的凭证不是有效 UTF-8 文本。".to_string())
}

fn secret_file_path(data_dir: &Path, secret_name: &str) -> Result<PathBuf, String> {
    if secret_name.is_empty()
        || secret_name.len() > 64
        || !secret_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("凭证名称无效。".to_string());
    }
    Ok(data_dir
        .join(SECRETS_DIR_NAME)
        .join(format!("{secret_name}.dpapi")))
}

/// Saves a secret as a DPAPI-protected file under `<data_dir>/secrets/<secret_name>.dpapi`.
pub fn save_dpapi_secret(data_dir: &Path, secret_name: &str, plaintext: &str) -> Result<(), String> {
    let target = secret_file_path(data_dir, secret_name)?;
    let secrets_dir = target
        .parent()
        .ok_or_else(|| "无法解析凭证存储目录。".to_string())?;
    std::fs::create_dir_all(secrets_dir).map_err(|e| format!("创建凭证目录失败: {e}"))?;

    let protected = protect_secret(plaintext)?;
    let temp = secrets_dir.join(format!(".{secret_name}.{}.tmp", Uuid::new_v4()));
    std::fs::write(&temp, protected.as_bytes()).map_err(|e| format!("写入加密凭证失败: {e}"))?;
    if let Err(err) = std::fs::rename(&temp, &target) {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("保存加密凭证失败: {err}"));
    }
    Ok(())
}

/// Loads and decrypts a secret from `<data_dir>/secrets/<secret_name>.dpapi`.
pub fn load_dpapi_secret(data_dir: &Path, secret_name: &str) -> Result<Option<String>, String> {
    let target = secret_file_path(data_dir, secret_name)?;
    if !target.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&target).map_err(|e| format!("读取加密凭证失败: {e}"))?;
    if raw.trim().is_empty() {
        return Ok(None);
    }
    let plain = unprotect_secret(&raw)?;
    if plain.is_empty() {
        Ok(None)
    } else {
        Ok(Some(plain))
    }
}

/// Checks whether a valid DPAPI-prefixed secret file exists without exposing plaintext.
pub fn has_dpapi_secret(data_dir: &Path, secret_name: &str) -> bool {
    let Ok(target) = secret_file_path(data_dir, secret_name) else {
        return false;
    };
    let Ok(raw) = std::fs::read_to_string(&target) else {
        return false;
    };
    let trimmed = raw.trim();
    trimmed
        .strip_prefix(DPAPI_PREFIX)
        .is_some_and(|rest| !rest.is_empty())
}

pub fn delete_dpapi_secret(data_dir: &Path, secret_name: &str) -> Result<(), String> {
    let target = secret_file_path(data_dir, secret_name)?;
    if target.exists() {
        std::fs::remove_file(&target).map_err(|e| format!("删除加密凭证失败: {e}"))?;
    }
    Ok(())
}

/// Redacts exact secret occurrences and Authorization header tokens (`Token ...`, `Basic ...`,
/// `Bearer ...`) from error messages and logs so secrets never leak.
pub fn redact_secrets(input: &str, secrets: &[&str]) -> String {
    let mut output = input.to_string();

    for secret in secrets {
        let trimmed = secret.trim();
        if trimmed.len() >= 3 {
            output = output.replace(trimmed, "[REDACTED]");
        }
        if !secret.is_empty() && *secret != trimmed && secret.len() >= 3 {
            output = output.replace(secret, "[REDACTED]");
        }
    }

    output = redact_auth_scheme(&output, "Token ");
    output = redact_auth_scheme(&output, "Basic ");
    output = redact_auth_scheme(&output, "Bearer ");
    output
}

fn redact_auth_scheme(text: &str, scheme_prefix: &str) -> String {
    let lower_scheme = scheme_prefix.to_ascii_lowercase();
    let mut result = String::with_capacity(text.len());
    let mut cursor = 0;

    while cursor < text.len() {
        let remaining = &text[cursor..];
        let lower_remaining = remaining.to_ascii_lowercase();
        let Some(rel_pos) = lower_remaining.find(&lower_scheme) else {
            result.push_str(remaining);
            break;
        };
        let match_start = cursor + rel_pos;
        // Ensure boundary before scheme keyword (start of string or non-alphanumeric).
        let boundary_ok = match_start == 0
            || !text[..match_start]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphanumeric());

        if !boundary_ok {
            let advance = rel_pos + 1;
            result.push_str(&remaining[..advance]);
            cursor += advance;
            continue;
        }

        let token_start = match_start + scheme_prefix.len();
        result.push_str(&text[cursor..token_start]);
        let after = &text[token_start..];
        let token_len = after
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';' | ')' | ']' | '}')
            })
            .unwrap_or(after.len());
        if token_len > 0 {
            result.push_str("[REDACTED]");
            cursor = token_start + token_len;
        } else {
            cursor = token_start;
        }
    }

    result
}

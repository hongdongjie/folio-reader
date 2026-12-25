use crate::contracts::Book;
use crate::db::books::{books_import_file_with_status_impl, books_list_impl};
use crate::db::DbState;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const APP_IDENTIFIER: &str = "local.folio.ai-reader";
pub const FLAG_NOTIFY_LIBRARY_CHANGED: &str = "--notify-library-changed";
pub const FLAG_OPEN_BOOK_ID: &str = "--open-book-id";
pub const FLAG_BOOK_ID: &str = "--book-id";

pub const EXIT_OK: i32 = 0;
pub const EXIT_ERROR: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_INVALID_INPUT: i32 = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliCommand {
    Help,
    Version {
        json: bool,
        data_dir: Option<PathBuf>,
    },
    Import {
        file_path: PathBuf,
        group_name: Option<String>,
        open: bool,
        no_notify: bool,
        json: bool,
        data_dir: Option<PathBuf>,
    },
    List {
        query: Option<String>,
        group_name: Option<String>,
        limit: Option<usize>,
        json: bool,
        data_dir: Option<PathBuf>,
    },
}

#[derive(Debug, Clone)]
pub struct CliError {
    pub exit_code: i32,
    pub message: String,
}

impl CliError {
    pub fn usage(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_USAGE,
            message: msg.into(),
        }
    }

    pub fn invalid_input(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_INVALID_INPUT,
            message: msg.into(),
        }
    }

    pub fn runtime(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_ERROR,
            message: msg.into(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct CliVersionOutput {
    pub name: &'static str,
    pub version: &'static str,
    pub data_dir: String,
    pub db_exists: bool,
    pub gui_running: bool,
}

#[derive(Debug, Serialize)]
pub struct CliImportOutput {
    pub book_id: String,
    pub title: String,
    pub author: String,
    pub source_format: String,
    pub group_name: String,
    pub file_hash: String,
    pub total_chapters: i64,
    pub already_existed: bool,
    pub gui_notified: bool,
    pub opened: bool,
    pub source_path: String,
}

#[derive(Debug, Serialize)]
pub struct CliBookSummary {
    pub book_id: String,
    pub title: String,
    pub author: String,
    pub source_format: String,
    pub group_name: String,
    pub completed: bool,
    pub total_chapters: i64,
    pub summarized_chapters: i64,
    pub card_count: i64,
}

impl From<&Book> for CliBookSummary {
    fn from(b: &Book) -> Self {
        Self {
            book_id: b.id.clone(),
            title: b.title.clone(),
            author: b.author.clone(),
            source_format: b.source_format.clone(),
            group_name: b.group_name.clone(),
            completed: b.completed,
            total_chapters: b.total_chapters,
            summarized_chapters: b.summarized_chapters,
            card_count: b.card_count,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct CliListOutput {
    pub total: usize,
    pub books: Vec<CliBookSummary>,
}

pub fn usage_text() -> &'static str {
    "folio-cli — Folio 阅读器命令行工具

用法:
  folio-cli import <文件路径> [--group <分组>] [--open] [--no-notify] [--json] [--data-dir <目录>]
  folio-cli list [--query <关键词>] [--group <分组>] [--limit <数量>] [--json] [--data-dir <目录>]
  folio-cli version [--json] [--data-dir <目录>]

说明:
  import    静默导入 .epub / .md / .markdown 至 Folio 书库（按 MD5 自动去重）。
            默认不拉起窗口；若 Folio 正在运行则静默通知刷新书架并同步手机端。
            传入 --open 可在导入后打开 Folio 并跳转到该书。
  list      查询当前书库书籍（可用于下载前查重）。
  version   输出版本与数据目录状态。
"
}

pub fn clean_path_string(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().to_string();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

pub fn resolve_data_dir(explicit: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(dir) = explicit {
        if !dir.as_os_str().is_empty() {
            return Ok(dir.to_path_buf());
        }
    }
    if let Some(raw) = std::env::var_os("FOLIO_DATA_DIR") {
        if !raw.is_empty() {
            return Ok(PathBuf::from(raw));
        }
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            if !appdata.is_empty() {
                return Ok(PathBuf::from(appdata).join(APP_IDENTIFIER));
            }
        }
        return Err("无法读取 APPDATA 环境变量以定位 Folio 数据目录".into());
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return Ok(PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join(APP_IDENTIFIER));
            }
        }
        return Err("无法读取 HOME 环境变量以定位 Folio 数据目录".into());
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            if !xdg.is_empty() {
                return Ok(PathBuf::from(xdg).join(APP_IDENTIFIER));
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return Ok(PathBuf::from(home)
                    .join(".local")
                    .join("share")
                    .join(APP_IDENTIFIER));
            }
        }
        Err("无法定位 Folio 数据目录，请设置 FOLIO_DATA_DIR".into())
    }
}

pub fn gui_mutex_name_for_data_dir(data_dir: &Path) -> String {
    let cleaned = clean_path_string(data_dir);
    #[cfg(windows)]
    let normalized = cleaned
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    #[cfg(not(windows))]
    let normalized = cleaned.trim_end_matches('/').to_string();

    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("Local\\FolioReaderGui_{}", &digest[..16])
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
pub struct GuiInstanceGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for GuiInstanceGuard {}
#[cfg(windows)]
unsafe impl Sync for GuiInstanceGuard {}

#[cfg(windows)]
impl Drop for GuiInstanceGuard {
    fn drop(&mut self) {
        if self.handle != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
            self.handle = 0;
        }
    }
}

#[cfg(not(windows))]
pub struct GuiInstanceGuard;

/// Acquires a process-lifetime named mutex bound to `data_dir` so `folio-cli` can accurately
/// detect whether a Folio GUI instance for this data directory is currently running without
/// launching a stray GUI window.
pub fn acquire_gui_instance_guard(data_dir: &Path) -> Option<GuiInstanceGuard> {
    #[cfg(windows)]
    {
        let name = gui_mutex_name_for_data_dir(data_dir);
        let wide = to_wide_null(&name);
        let handle = unsafe {
            windows_sys::Win32::System::Threading::CreateMutexW(
                std::ptr::null(),
                0,
                wide.as_ptr(),
            )
        };
        if handle == 0 {
            None
        } else {
            Some(GuiInstanceGuard { handle })
        }
    }
    #[cfg(not(windows))]
    {
        let _ = data_dir;
        Some(GuiInstanceGuard)
    }
}

/// Checks whether a Folio GUI instance using `data_dir` is currently running.
pub fn is_gui_running_for_data_dir(data_dir: &Path) -> bool {
    #[cfg(windows)]
    {
        // SYNCHRONIZE access right (0x0010_0000) is sufficient to probe mutex existence.
        const SYNCHRONIZE_ACCESS: u32 = 0x0010_0000;
        let name = gui_mutex_name_for_data_dir(data_dir);
        let wide = to_wide_null(&name);
        let handle = unsafe {
            windows_sys::Win32::System::Threading::OpenMutexW(
                SYNCHRONIZE_ACCESS,
                0,
                wide.as_ptr(),
            )
        };
        if handle == 0 {
            false
        } else {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(handle);
            }
            true
        }
    }
    #[cfg(not(windows))]
    {
        let _ = data_dir;
        false
    }
}

pub fn resolve_gui_executable(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    if let Some(raw) = std::env::var_os("FOLIO_GUI_EXE") {
        let p = PathBuf::from(raw);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            #[cfg(windows)]
            let candidates = ["Folio.exe", "folio-reader.exe"];
            #[cfg(not(windows))]
            let candidates = ["Folio", "folio-reader"];
            for name in candidates {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(raw_dir) = std::env::var_os("FOLIO_INSTALL_DIR") {
            let candidate = PathBuf::from(raw_dir).join("Folio.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app_data)
                .join("Programs")
                .join("Folio")
                .join("Folio.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            let candidate = PathBuf::from(program_files).join("Folio").join("Folio.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn spawn_gui_command(
    gui_exe: &Path,
    args: &[&str],
    explicit_data_dir: Option<&Path>,
    hidden: bool,
) -> Result<(), String> {
    let mut cmd = Command::new(gui_exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(dir) = explicit_data_dir {
        cmd.env("FOLIO_DATA_DIR", dir);
    }
    #[cfg(windows)]
    if hidden {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = hidden;

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("启动 Folio 进程失败 ({}): {e}", gui_exe.display()))
}

pub fn notify_running_gui_library_changed(
    data_dir: &Path,
    explicit_data_dir: Option<&Path>,
    book_id: &str,
) -> bool {
    if !is_gui_running_for_data_dir(data_dir) {
        return false;
    }
    let Some(gui_exe) = resolve_gui_executable(None) else {
        return false;
    };
    let args = [FLAG_NOTIFY_LIBRARY_CHANGED, FLAG_BOOK_ID, book_id];
    spawn_gui_command(&gui_exe, &args, explicit_data_dir, true).is_ok()
}

pub fn launch_gui_open_book(
    explicit_data_dir: Option<&Path>,
    book_id: &str,
) -> Result<bool, String> {
    let Some(gui_exe) = resolve_gui_executable(None) else {
        return Err("找不到 Folio.exe，无法打开阅读器窗口".into());
    };
    let args = [FLAG_OPEN_BOOK_ID, book_id];
    spawn_gui_command(&gui_exe, &args, explicit_data_dir, false)?;
    Ok(true)
}

fn next_flag_value(
    args: &[String],
    idx: &mut usize,
    flag_name: &str,
) -> Result<String, CliError> {
    *idx += 1;
    let Some(val) = args.get(*idx) else {
        return Err(CliError::usage(format!("参数 {flag_name} 缺少取值")));
    };
    if val.trim().is_empty() {
        return Err(CliError::usage(format!("参数 {flag_name} 的取值不能为空")));
    }
    Ok(val.clone())
}

pub fn parse_cli_args(args: &[String]) -> Result<CliCommand, CliError> {
    let Some(first) = args.first().map(String::as_str) else {
        return Ok(CliCommand::Help);
    };

    match first {
        "-h" | "--help" | "help" => Ok(CliCommand::Help),
        "-V" | "--version" | "version" => {
            let mut json = false;
            let mut data_dir = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--json" => json = true,
                    "--data-dir" => {
                        let v = next_flag_value(args, &mut i, "--data-dir")?;
                        data_dir = Some(PathBuf::from(v));
                    }
                    "-h" | "--help" => return Ok(CliCommand::Help),
                    other => {
                        return Err(CliError::usage(format!("version 不支持参数: {other}")));
                    }
                }
                i += 1;
            }
            Ok(CliCommand::Version { json, data_dir })
        }
        "import" => {
            let mut file_path: Option<PathBuf> = None;
            let mut group_name: Option<String> = None;
            let mut open = false;
            let mut no_notify = false;
            let mut json = false;
            let mut data_dir: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "-h" | "--help" => return Ok(CliCommand::Help),
                    "--json" => json = true,
                    "--open" => open = true,
                    "--no-notify" => no_notify = true,
                    "--group" => {
                        group_name = Some(next_flag_value(args, &mut i, "--group")?);
                    }
                    "--data-dir" => {
                        let v = next_flag_value(args, &mut i, "--data-dir")?;
                        data_dir = Some(PathBuf::from(v));
                    }
                    arg if arg.starts_with('-') => {
                        return Err(CliError::usage(format!("import 不支持选项: {arg}")));
                    }
                    positional => {
                        if file_path.is_some() {
                            return Err(CliError::usage(
                                "import 每次仅接受一个文件路径参数".to_string(),
                            ));
                        }
                        file_path = Some(PathBuf::from(positional));
                    }
                }
                i += 1;
            }
            let Some(file_path) = file_path else {
                return Err(CliError::usage("import 缺少待导入的文件路径".to_string()));
            };
            Ok(CliCommand::Import {
                file_path,
                group_name,
                open,
                no_notify,
                json,
                data_dir,
            })
        }
        "list" => {
            let mut query: Option<String> = None;
            let mut group_name: Option<String> = None;
            let mut limit: Option<usize> = None;
            let mut json = false;
            let mut data_dir: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "-h" | "--help" => return Ok(CliCommand::Help),
                    "--json" => json = true,
                    "--query" | "-q" => {
                        query = Some(next_flag_value(args, &mut i, "--query")?);
                    }
                    "--group" => {
                        group_name = Some(next_flag_value(args, &mut i, "--group")?);
                    }
                    "--limit" => {
                        let raw = next_flag_value(args, &mut i, "--limit")?;
                        let parsed = raw
                            .parse::<usize>()
                            .map_err(|_| CliError::usage(format!("无效的 --limit 值: {raw}")))?;
                        limit = Some(parsed);
                    }
                    "--data-dir" => {
                        let v = next_flag_value(args, &mut i, "--data-dir")?;
                        data_dir = Some(PathBuf::from(v));
                    }
                    other => {
                        return Err(CliError::usage(format!("list 不支持参数: {other}")));
                    }
                }
                i += 1;
            }
            Ok(CliCommand::List {
                query,
                group_name,
                limit,
                json,
                data_dir,
            })
        }
        other => Err(CliError::usage(format!(
            "未知子命令: {other}（可用子命令: import, list, version）"
        ))),
    }
}

pub fn execute_cli_command(cmd: CliCommand) -> Result<String, CliError> {
    match cmd {
        CliCommand::Help => Ok(usage_text().to_string()),
        CliCommand::Version { json, data_dir } => {
            let resolved_dir = resolve_data_dir(data_dir.as_deref()).map_err(CliError::runtime)?;
            let db_exists = resolved_dir.join("folio.db").is_file();
            let gui_running = is_gui_running_for_data_dir(&resolved_dir);
            let out = CliVersionOutput {
                name: "folio-cli",
                version: env!("CARGO_PKG_VERSION"),
                data_dir: clean_path_string(&resolved_dir),
                db_exists,
                gui_running,
            };
            if json {
                serde_json::to_string(&out)
                    .map_err(|e| CliError::runtime(format!("序列化版本信息失败: {e}")))
            } else {
                Ok(format!("{} {}", out.name, out.version))
            }
        }
        CliCommand::Import {
            file_path,
            group_name,
            open,
            no_notify,
            json,
            data_dir,
        } => {
            if !file_path.is_file() {
                return Err(CliError::invalid_input(format!(
                    "找不到要导入的文件: {}",
                    file_path.display()
                )));
            }
            let ext_ok = file_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|ext| {
                    ext.eq_ignore_ascii_case("epub")
                        || ext.eq_ignore_ascii_case("md")
                        || ext.eq_ignore_ascii_case("markdown")
                })
                .unwrap_or(false);
            if !ext_ok {
                return Err(CliError::invalid_input(format!(
                    "暂不支持该文件格式，仅支持 .epub、.md 或 .markdown: {}",
                    file_path.display()
                )));
            }

            let resolved_dir = resolve_data_dir(data_dir.as_deref()).map_err(CliError::runtime)?;
            let db_state = DbState::open(&resolved_dir.join("folio.db")).map_err(CliError::runtime)?;
            let clean_source = clean_path_string(&file_path);
            let group_requested = group_name
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);

            let outcome =
                books_import_file_with_status_impl(&db_state, &clean_source, group_name)
                    .map_err(CliError::runtime)?;

            // Close SQLite connection before optionally notifying or launching the GUI.
            drop(db_state);

            let mut gui_notified = false;
            let mut opened = false;
            if open {
                opened = launch_gui_open_book(data_dir.as_deref(), &outcome.book.id)
                    .map_err(CliError::runtime)?;
                gui_notified = opened;
            } else if !no_notify && (!outcome.already_existed || group_requested) {
                gui_notified = notify_running_gui_library_changed(
                    &resolved_dir,
                    data_dir.as_deref(),
                    &outcome.book.id,
                );
            }

            let out = CliImportOutput {
                book_id: outcome.book.id,
                title: outcome.book.title,
                author: outcome.book.author,
                source_format: outcome.book.source_format,
                group_name: outcome.book.group_name,
                file_hash: outcome.book.file_hash,
                total_chapters: outcome.book.total_chapters,
                already_existed: outcome.already_existed,
                gui_notified,
                opened,
                source_path: clean_source,
            };

            if json {
                serde_json::to_string(&out)
                    .map_err(|e| CliError::runtime(format!("序列化导入结果失败: {e}")))
            } else if out.already_existed {
                Ok(format!(
                    "书库已存在《{}》（{}），未重复导入",
                    out.title, out.book_id
                ))
            } else {
                Ok(format!(
                    "已静默导入《{}》（{}，{} 章）",
                    out.title, out.book_id, out.total_chapters
                ))
            }
        }
        CliCommand::List {
            query,
            group_name,
            limit,
            json,
            data_dir,
        } => {
            let resolved_dir = resolve_data_dir(data_dir.as_deref()).map_err(CliError::runtime)?;
            let db_path = resolved_dir.join("folio.db");
            let books = if db_path.is_file() {
                let db_state = DbState::open(&db_path).map_err(CliError::runtime)?;
                books_list_impl(&db_state, query, group_name).map_err(CliError::runtime)?
            } else {
                Vec::new()
            };

            let total = books.len();
            let summaries: Vec<CliBookSummary> = match limit {
                Some(n) => books.iter().take(n).map(CliBookSummary::from).collect(),
                None => books.iter().map(CliBookSummary::from).collect(),
            };

            if json {
                let out = CliListOutput {
                    total,
                    books: summaries,
                };
                serde_json::to_string(&out)
                    .map_err(|e| CliError::runtime(format!("序列化书库列表失败: {e}")))
            } else if summaries.is_empty() {
                Ok("书库中暂无匹配书籍".to_string())
            } else {
                let mut lines = Vec::with_capacity(summaries.len());
                for b in summaries {
                    let author = if b.author.is_empty() {
                        "未知作者"
                    } else {
                        b.author.as_str()
                    };
                    lines.push(format!("{} | {} | {} | {}", b.book_id, b.title, author, b.source_format));
                }
                Ok(lines.join("\n"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn build_minimal_test_epub(title: &str, author: &str) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut zip = ZipWriter::new(std::io::Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            zip.start_file("mimetype", opts).unwrap();
            zip.write_all(b"application/epub+zip").unwrap();
            zip.start_file("META-INF/container.xml", opts).unwrap();
            zip.write_all(
                br#"<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
            )
            .unwrap();
            zip.start_file("OEBPS/content.opf", opts).unwrap();
            zip.write_all(
                format!(
                    r#"<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>{title}</dc:title>
    <dc:creator>{author}</dc:creator>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>"#
                )
                .as_bytes(),
            )
            .unwrap();
            zip.start_file("OEBPS/ch1.xhtml", opts).unwrap();
            zip.write_all(
                r#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title></head>
  <body><h1>第一章</h1><p>这是一段用于 CLI 静默导入测试的正文内容。</p></body>
</html>"#
                    .as_bytes(),
            )
            .unwrap();
            zip.finish().unwrap();
        }
        buf
    }

    #[test]
    fn parse_cli_args_handles_import_list_version() {
        let cmd = parse_cli_args(&[
            "import".into(),
            "D:\\Books\\demo.epub".into(),
            "--group".into(),
            "精读".into(),
            "--json".into(),
            "--no-notify".into(),
        ])
        .unwrap();
        assert_eq!(
            cmd,
            CliCommand::Import {
                file_path: PathBuf::from("D:\\Books\\demo.epub"),
                group_name: Some("精读".into()),
                open: false,
                no_notify: true,
                json: true,
                data_dir: None,
            }
        );

        let list_cmd = parse_cli_args(&[
            "list".into(),
            "--query".into(),
            "深度".into(),
            "--limit".into(),
            "5".into(),
            "--json".into(),
        ])
        .unwrap();
        assert_eq!(
            list_cmd,
            CliCommand::List {
                query: Some("深度".into()),
                group_name: None,
                limit: Some(5),
                json: true,
                data_dir: None,
            }
        );

        let err = parse_cli_args(&["import".into()]).unwrap_err();
        assert_eq!(err.exit_code, EXIT_USAGE);
    }

    #[test]
    fn execute_import_dedups_and_lists_cleanly() {
        let temp = std::env::temp_dir().join(format!("folio_cli_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        let data_dir = temp.join("data");
        let epub_path = temp.join("sample.epub");
        let pdf_path = temp.join("unsupported.pdf");
        std::fs::write(&epub_path, build_minimal_test_epub("静默导入测试书", "测试作者")).unwrap();
        std::fs::write(&pdf_path, b"%PDF-1.4 dummy").unwrap();

        // Empty data dir should list cleanly without creating folio.db
        let empty_list = execute_cli_command(CliCommand::List {
            query: None,
            group_name: None,
            limit: None,
            json: true,
            data_dir: Some(data_dir.clone()),
        })
        .unwrap();
        let empty_json: serde_json::Value = serde_json::from_str(&empty_list).unwrap();
        assert_eq!(empty_json["total"], 0);
        assert!(!data_dir.join("folio.db").exists());

        // Unsupported PDF returns EXIT_INVALID_INPUT
        let pdf_err = execute_cli_command(CliCommand::Import {
            file_path: pdf_path,
            group_name: None,
            open: false,
            no_notify: true,
            json: true,
            data_dir: Some(data_dir.clone()),
        })
        .unwrap_err();
        assert_eq!(pdf_err.exit_code, EXIT_INVALID_INPUT);

        // First import creates a new book
        let first_out = execute_cli_command(CliCommand::Import {
            file_path: epub_path.clone(),
            group_name: Some("Z-Library".into()),
            open: false,
            no_notify: true,
            json: true,
            data_dir: Some(data_dir.clone()),
        })
        .unwrap();
        let first_json: serde_json::Value = serde_json::from_str(&first_out).unwrap();
        assert_eq!(first_json["title"], "静默导入测试书");
        assert_eq!(first_json["author"], "测试作者");
        assert_eq!(first_json["group_name"], "Z-Library");
        assert_eq!(first_json["already_existed"], false);
        assert_eq!(first_json["gui_notified"], false);
        assert_eq!(first_json["opened"], false);
        let book_id = first_json["book_id"].as_str().unwrap().to_string();

        // Second import of identical EPUB detects MD5 duplicate
        let second_out = execute_cli_command(CliCommand::Import {
            file_path: epub_path,
            group_name: None,
            open: false,
            no_notify: true,
            json: true,
            data_dir: Some(data_dir.clone()),
        })
        .unwrap();
        let second_json: serde_json::Value = serde_json::from_str(&second_out).unwrap();
        assert_eq!(second_json["book_id"], book_id);
        assert_eq!(second_json["already_existed"], true);

        // List with query finds the imported book
        let list_out = execute_cli_command(CliCommand::List {
            query: Some("静默导入".into()),
            group_name: None,
            limit: Some(10),
            json: true,
            data_dir: Some(data_dir.clone()),
        })
        .unwrap();
        let list_json: serde_json::Value = serde_json::from_str(&list_out).unwrap();
        assert_eq!(list_json["total"], 1);
        assert_eq!(list_json["books"][0]["book_id"], book_id);

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[cfg(windows)]
    #[test]
    fn gui_mutex_guard_reports_running_state_for_matching_data_dir() {
        let dir = std::env::temp_dir().join(format!("folio_mutex_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!is_gui_running_for_data_dir(&dir));
        {
            let _guard = acquire_gui_instance_guard(&dir).expect("should acquire named mutex");
            assert!(is_gui_running_for_data_dir(&dir));
        }
        assert!(!is_gui_running_for_data_dir(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

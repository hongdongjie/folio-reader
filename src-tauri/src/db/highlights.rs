use crate::contracts::Highlight;
use crate::db::{now_iso, DbState};
use rusqlite::params;
use tauri::State;
use uuid::Uuid;

pub fn highlights_list_impl(state: &DbState, book_id: &str) -> Result<Vec<Highlight>, String> {
    let conn = state.lock_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, chapter_id, cfi_range, source_id, quote, color, created_at
             FROM highlights
             WHERE book_id = ?1
             ORDER BY created_at DESC",
        )
        .map_err(|e| format!("查询高亮列表失败: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], |row| {
            Ok(Highlight {
                id: row.get(0)?,
                book_id: row.get(1)?,
                chapter_id: row.get(2)?,
                cfi_range: row.get(3)?,
                source_id: row.get(4)?,
                quote: row.get(5)?,
                color: row.get(6)?,
                created_at: row.get(7)?,
            })
        })
        .map_err(|e| format!("读取高亮列表失败: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析高亮记录失败: {e}"))
}

pub fn highlights_create_impl(
    state: &DbState,
    book_id: &str,
    chapter_id: &str,
    cfi_range: &str,
    source_id: Option<String>,
    quote: &str,
    color: Option<String>,
) -> Result<Highlight, String> {
    if cfi_range.trim().is_empty() {
        return Err("高亮位置 cfiRange 不能为空".into());
    }
    if quote.trim().is_empty() {
        return Err("高亮引文 quote 不能为空".into());
    }
    let resolved_color = match color.as_deref().map(str::trim) {
        None | Some("") | Some("amber") => "amber".to_string(),
        Some("sage") => "sage".to_string(),
        Some("sky") => "sky".to_string(),
        Some(other) => return Err(format!("不支持的高亮颜色: {other}")),
    };

    let id = format!("hl_{}", Uuid::new_v4().simple());
    let created_at = now_iso();
    let clean_source_id = source_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let conn = state.lock_conn()?;
    conn.execute(
        "INSERT INTO highlights (id, book_id, chapter_id, cfi_range, source_id, quote, color, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            id,
            book_id,
            chapter_id,
            cfi_range,
            clean_source_id,
            quote,
            resolved_color,
            created_at,
        ],
    )
    .map_err(|e| format!("保存高亮失败: {e}"))?;

    Ok(Highlight {
        id,
        book_id: book_id.to_string(),
        chapter_id: chapter_id.to_string(),
        cfi_range: cfi_range.to_string(),
        source_id: clean_source_id,
        quote: quote.to_string(),
        color: resolved_color,
        created_at,
    })
}

pub fn highlights_delete_impl(state: &DbState, highlight_id: &str) -> Result<(), String> {
    let conn = state.lock_conn()?;
    conn.execute("DELETE FROM highlights WHERE id = ?1", params![highlight_id])
        .map_err(|e| format!("删除高亮失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn highlights_list(
    state: State<'_, DbState>,
    book_id: String,
) -> Result<Vec<Highlight>, String> {
    highlights_list_impl(&state, &book_id)
}

#[tauri::command]
pub fn highlights_create(
    state: State<'_, DbState>,
    book_id: String,
    chapter_id: String,
    cfi_range: String,
    source_id: Option<String>,
    quote: String,
    color: Option<String>,
) -> Result<Highlight, String> {
    highlights_create_impl(
        &state,
        &book_id,
        &chapter_id,
        &cfi_range,
        source_id,
        &quote,
        color,
    )
}

#[tauri::command]
pub fn highlights_delete(state: State<'_, DbState>, highlight_id: String) -> Result<(), String> {
    highlights_delete_impl(&state, &highlight_id)
}

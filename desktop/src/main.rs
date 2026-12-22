//! Paletta desktop app: a Tauri window around the same web app the server
//! serves. Saved palettes live in the same file as the server's
//! (`<data dir>/paletta/palettes.json`), and exports go through a native
//! save dialog because webviews don't handle `<a download>` themselves.

// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

const MAX_PALETTES: usize = 1024 * 1024;

/// Folder of the last export, so the next save dialog opens there.
static LAST_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

fn palettes_path(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.path().data_dir().map_err(|e| e.to_string())?;
    Ok(base.join("paletta").join("palettes.json"))
}

/// Writes through a temp file so a crash never leaves a half-written file.
fn write_atomic(path: &PathBuf, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(tmp, path)
}

#[tauri::command]
fn load_palettes(app: AppHandle) -> Result<String, String> {
    match fs::read_to_string(palettes_path(&app)?) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("[]".into()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn save_palettes(app: AppHandle, body: String) -> Result<(), String> {
    if body.len() > MAX_PALETTES {
        return Err("palette list too large".into());
    }
    match serde_json::from_str::<serde_json::Value>(&body) {
        Ok(serde_json::Value::Array(_)) => {}
        _ => return Err("expected a JSON array".into()),
    }
    write_atomic(&palettes_path(&app)?, body.as_bytes()).map_err(|e| e.to_string())
}

/// Asks where to save, then writes the raw request body there.
/// Returns false when the user cancels. Async so the blocking dialog
/// runs off the main thread.
#[tauri::command]
async fn save_file(app: AppHandle, request: Request<'_>) -> Result<bool, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .unwrap_or_else(|| "paletta-export".into());
    let mut dialog = app.dialog().file().set_file_name(&name);
    if let Some(ext) = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()) {
        dialog = dialog.add_filter(ext.to_uppercase(), &[ext.as_str()]);
    }
    // Last export folder, else Downloads, else home. Always set one: otherwise the
    // dialog opens in the working directory, which for an AppImage is its read-only mount.
    let last = LAST_DIR.lock().ok().and_then(|d| d.clone());
    let start = [last, app.path().download_dir().ok(), app.path().home_dir().ok()]
        .into_iter()
        .flatten()
        .find(|d| d.is_dir());
    if let Some(dir) = start {
        dialog = dialog.set_directory(dir);
    }
    let Some(target) = dialog.blocking_save_file() else { return Ok(false) };
    let path = target.into_path().map_err(|e| e.to_string())?;
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    if let (Some(dir), Ok(mut last)) = (path.parent(), LAST_DIR.lock()) {
        *last = Some(dir.to_path_buf());
    }
    Ok(true)
}

/// Decodes the `encodeURIComponent` file name sent from the page.
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    // Never let a name escape the chosen folder.
    String::from_utf8_lossy(&out).replace(['/', '\\'], "_")
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![load_palettes, save_palettes, save_file])
        .run(tauri::generate_context!())
        .expect("error while running Paletta");
}

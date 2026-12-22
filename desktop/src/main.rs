#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::Mutex;

use paletta_core::ZipWriter;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

const MAX_PALETTES: usize = 1024 * 1024;

static LAST_EXPORT_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

fn palettes_path(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.path().data_dir().map_err(|e| e.to_string())?;
    Ok(base.join("paletta").join("palettes.json"))
}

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

/// Starts in the last export folder, else Downloads, else home; never the working
/// directory, which for an AppImage is its read-only mount.
fn pick_save_path(app: &AppHandle, name: &str) -> Result<Option<PathBuf>, String> {
    let mut dialog = app.dialog().file().set_file_name(name);
    if let Some(ext) = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()) {
        dialog = dialog.add_filter(ext.to_uppercase(), &[ext.as_str()]);
    }
    let last = LAST_EXPORT_DIR.lock().ok().and_then(|d| d.clone());
    let start = [last, app.path().download_dir().ok(), app.path().home_dir().ok()]
        .into_iter()
        .flatten()
        .find(|d| d.is_dir());
    if let Some(dir) = start {
        dialog = dialog.set_directory(dir);
    }
    let Some(target) = dialog.blocking_save_file() else { return Ok(None) };
    let path = target.into_path().map_err(|e| e.to_string())?;
    if let (Some(dir), Ok(mut last)) = (path.parent(), LAST_EXPORT_DIR.lock()) {
        *last = Some(dir.to_path_buf());
    }
    Ok(Some(path))
}

fn header_name(request: &Request<'_>) -> Option<String> {
    request.headers().get("x-file-name").and_then(|v| v.to_str().ok()).map(percent_decode)
}

fn file_name_only(name: &str) -> String {
    name.replace(['/', '\\'], "_")
}

/// Returns false if the user cancels the dialog.
#[tauri::command]
async fn save_file(app: AppHandle, request: Request<'_>) -> Result<bool, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let name = file_name_only(&header_name(&request).unwrap_or_else(|| "paletta-export".into()));
    let Some(path) = pick_save_path(&app, &name)? else { return Ok(false) };
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(true)
}

struct Export {
    zip: ZipWriter<BufWriter<File>>,
    path: PathBuf,
}

static EXPORT: Mutex<Option<Export>> = Mutex::new(None);

fn export_lock() -> Result<std::sync::MutexGuard<'static, Option<Export>>, String> {
    EXPORT.lock().map_err(|_| "export state is poisoned".to_string())
}

/// Drops an unfinished export and deletes its partial file.
fn discard(export: Option<Export>) {
    if let Some(e) = export {
        drop(e.zip);
        let _ = fs::remove_file(e.path);
    }
}

/// Returns false if the user cancels the dialog.
#[tauri::command]
async fn export_begin(app: AppHandle, name: String, dos_time: u16, dos_date: u16) -> Result<bool, String> {
    discard(export_lock()?.take());
    let Some(path) = pick_save_path(&app, &file_name_only(&name))? else { return Ok(false) };
    let file = File::create(&path).map_err(|e| format!("can't create {}: {e}", path.display()))?;
    let zip = ZipWriter::new(BufWriter::with_capacity(1 << 20, file), dos_time, dos_date);
    *export_lock()? = Some(Export { zip, path });
    Ok(true)
}

/// Adds the raw body as the zip entry named in the `x-file-name` header.
#[tauri::command]
async fn export_add(request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let name = header_name(&request).ok_or("missing file name")?;
    let mut guard = export_lock()?;
    let export = guard.as_mut().ok_or("no export in progress")?;
    if let Err(e) = export.zip.add(name.as_bytes(), bytes) {
        discard(guard.take());
        return Err(e.to_string());
    }
    Ok(())
}

#[tauri::command]
async fn export_finish() -> Result<(), String> {
    let Export { zip, path } = export_lock()?.take().ok_or("no export in progress")?;
    let result = zip.finish().and_then(|w| w.into_inner().map_err(|e| e.into_error())).and_then(|f| f.sync_all());
    if let Err(e) = result {
        let _ = fs::remove_file(&path);
        return Err(e.to_string());
    }
    Ok(())
}

/// Deletes the partial file.
#[tauri::command]
async fn export_abort() -> Result<(), String> {
    discard(export_lock()?.take());
    Ok(())
}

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
    String::from_utf8_lossy(&out).into_owned()
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            load_palettes,
            save_palettes,
            save_file,
            export_begin,
            export_add,
            export_finish,
            export_abort
        ])
        .run(tauri::generate_context!())
        .expect("error while running Paletta");
}

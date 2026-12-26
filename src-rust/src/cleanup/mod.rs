//! File collection jobs use private, on-disk SQLite indexes. Only a page or a
//! progress snapshot crosses the UI boundary; cancellation is checked during I/O.
mod archive;
mod backup;
mod index;
mod machine;
mod restore;
mod task;
#[cfg(test)]
mod tests;

use anyhow::{anyhow, bail, ensure, Context, Result};
use chrono::{DateTime, SecondsFormat, Utc};
use once_cell::sync::Lazy;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File, Metadata},
    io::{self, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};
use tempfile::{NamedTempFile, TempDir};
use uuid::Uuid;

const CHUNK: usize = 64 * 1024;
const MAX_FILES: u64 = 1_000_000;
const MAX_ENTRY: u64 = 16 << 30;
const MAX_RESTORE: u64 = 64 << 30;
const MAX_MANIFEST: u64 = 256 << 20;
const MAX_LINE: usize = 32 * 1024;
const VOLUMES: &str = include_str!("../../windows/win32-volumes.ps1");

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn timestamp(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn modified(meta: &Metadata) -> Result<i64> {
    let time = meta.modified()?;
    let ms = match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => (duration.as_nanos() + 500_000) as i128 / 1_000_000,
        Err(e) => -((e.duration().as_nanos() + 500_000) as i128 / 1_000_000),
    };
    Ok(ms.try_into()?)
}

fn uuid() -> String {
    Uuid::new_v4().to_string()
}

fn state_dir() -> PathBuf {
    #[cfg(test)]
    if let Some(path) = tests::STATE.get() {
        return path.clone();
    }
    crate::data_dir().join("cleanup")
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn check_cancel(cancel: &AtomicBool) -> Result<()> {
    ensure!(!cancel.load(Ordering::Relaxed), "操作已取消。");
    Ok(())
}

fn temp_index() -> Result<TempDir> {
    let dir = state_dir().join("indexes");
    fs::create_dir_all(&dir)?;
    Ok(tempfile::Builder::new().prefix("opai-").tempdir_in(dir)?)
}

fn database(dir: &Path) -> Result<Connection> {
    let db = Connection::open(dir.join("index.sqlite"))?;
    db.busy_timeout(Duration::from_secs(10))?;
    db.execute_batch(
        "PRAGMA temp_store = FILE; PRAGMA cache_size = -3072; PRAGMA synchronous = NORMAL;",
    )?;
    Ok(db)
}

fn segment(name: &str) -> Result<()> {
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((base.starts_with("COM") || base.starts_with("LPT"))
        && base.chars().count() == 4
        && base.ends_with([
            '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³',
        ]));
    ensure!(
        !name.is_empty()
            && !reserved
            && !name.ends_with([' ', '.'])
            && !name
                .chars()
                .any(|ch| ch.is_control() || "\\/:*?\"<>|".contains(ch))
            && name.encode_utf16().count() <= 255,
        "无效的 Windows 路径段：{name}"
    );
    Ok(())
}

fn absolute(value: &str) -> Result<PathBuf> {
    let value = value.replace('/', "\\");
    let body = match value.as_bytes() {
        [letter, b':', b'\\', ..] if letter.is_ascii_alphabetic() => &value[3..],
        [b'\\', b'\\', ..] if !value.starts_with(r"\\?\") && !value.starts_with(r"\\.\") => {
            ensure!(
                value[2..].split('\\').filter(|s| !s.is_empty()).count() >= 2,
                "无效的网络路径。"
            );
            &value[2..]
        }
        _ => bail!("请选择绝对路径。"),
    };
    for part in body
        .trim_end_matches('\\')
        .split('\\')
        .filter(|s| !s.is_empty())
    {
        segment(part)?;
    }
    let path = PathBuf::from(value);
    ensure!(path.is_absolute(), "无效的绝对路径。");
    Ok(path)
}

fn is_reparse(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

// Some Win32 functions used by tempfile and fs2 do not add a long-path prefix.
// Only apply it after validating a user-facing absolute path.
fn io_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if s.len() > 210 && !s.starts_with(r"\\?\") {
            return if let Some(unc) = s.strip_prefix(r"\\") {
                PathBuf::from(format!(r"\\?\UNC\{unc}"))
            } else {
                PathBuf::from(format!(r"\\?\{s}"))
            };
        }
    }
    path.to_path_buf()
}

/// Check existing ancestors before opening a source or creating any output.
fn check_path(path: &Path) -> Result<()> {
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component);
        if !current.is_absolute() {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                ensure!(
                    !is_reparse(&meta),
                    "路径经过重解析点：{}",
                    current.display()
                );
                ensure!(current == path || meta.is_dir(), "上级路径不是目录。");
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => break,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn drives() -> Result<Value> {
    let mut data = crate::powershell(VOLUMES, &json!({"action":"drives"}))?;
    let list = data["drives"]
        .as_array_mut()
        .context("无法读取本地磁盘列表。")?;
    for drive in list.iter_mut() {
        drive["fixed"] = json!(true);
        if text(&drive["volume"]).is_empty() {
            drive["volume"] = Value::Null;
        }
    }
    Ok(data["drives"].take())
}

fn extension(s: &str) -> Option<String> {
    let part = s.trim().strip_prefix('.').unwrap_or(s.trim());
    if !part.as_bytes().first()?.is_ascii_alphanumeric()
        || part.contains("..")
        || !part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
    {
        return None;
    }
    Some(format!(".{}", part.to_ascii_lowercase()))
}

fn preferences(patch: Option<&Value>) -> Result<Value> {
    static SAVE: Mutex<()> = Mutex::new(());
    let _guard = lock(&SAVE);
    let path = state_dir().join("preferences.json");
    let mut settings: Value = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if let Some(changes) = patch.and_then(Value::as_object) {
        for (key, value) in changes {
            settings[key] = value.clone();
        }
    }
    let mut seen = HashSet::new();
    let extensions: Vec<_> = strings(&settings["customExtensions"])
        .filter_map(extension)
        .filter(|ext| seen.insert(ext.clone()))
        .collect();
    let mut paths = HashSet::new();
    let excluded: Vec<_> = strings(&settings["excludedDirectories"])
        .filter(|path| !path.is_empty() && paths.insert(path.to_lowercase()))
        .collect();
    let result = json!({
        "customExtensions":extensions, "excludedDirectories":excluded,
        "lastBackupDirectory":settings["lastBackupDirectory"].as_str(),
        "lastRestoreDirectory":settings["lastRestoreDirectory"].as_str(),
        "conflictPolicy":conflict_policy(&settings["conflictPolicy"]),
        "memoryBudgetMb":settings["memoryBudgetMb"].as_i64().unwrap_or(256).clamp(128,1024),
        "autoHandleLocks":settings["autoHandleLocks"] == true
    });
    if patch.is_some() {
        fs::create_dir_all(state_dir())?;
        let mut pending = NamedTempFile::new_in(state_dir())?;
        serde_json::to_writer(&mut pending, &result)?;
        pending.as_file().sync_all()?;
        pending.persist(path)?;
    }
    Ok(result)
}

fn conflict_policy(raw: &Value) -> &'static str {
    match text(raw) {
        "overwrite" => "overwrite",
        "rename" => "rename",
        _ => "skip",
    }
}

pub fn is_busy() -> bool {
    task::busy() || index::scanning()
}

/// Drop only the private TempDirs owned by the current session. Preferences,
/// results, and files chosen by the user are intentionally retained.
pub fn shutdown() {
    index::clear();
    restore::clear();
}

pub fn handle(method: &str, args: &[Value]) -> Result<Value> {
    let first = args.first().unwrap_or(&Value::Null);
    let second = args.get(1).unwrap_or(&Value::Null);
    match method {
        "preferences" => preferences(None),
        "save-preferences" => preferences(Some(first)),
        "drives" => drives(),
        "scan" => index::start(first.clone()),
        "scan-state" | "scan-summary" | "scan-cancel" | "scan-page" | "select" | "selection"
        | "freeze" => index::handle(method, text(first), second),
        "start" => task::start(first.clone()),
        "task-state" | "task-cancel" | "task-results" | "export" | "locks" | "resolve-locks" => {
            task::handle(method, text(first), second)
        }
        "zip" | "restore-page" | "check-restore" => restore::handle(method, first, second),
        _ => bail!("未知的文件归集操作。"),
    }
}

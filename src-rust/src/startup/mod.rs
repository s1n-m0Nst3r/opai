//! The WebView sends opaque IDs only. The Rust host resolves each operation to a scanned
//! item and rechecks the live source before changing it.
mod backups;
mod icons;
mod model;
mod platform;

use anyhow::{anyhow, bail, ensure, Context, Result};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Mutex, RwLock},
};

use backups::Records;
use model::{approval_value, Backup, Change, Entry, Source, Status};
use platform::{Platform, Scan, Windows};

const CONFLICT: &str = "启动项或状态已发生变化。请刷新后重新检查。";
const BACKUP_CONFLICT: &str = "当前状态与 opai 保存的备份不一致，未覆盖原配置。";
const BAD_BACKUP: &str = "备份无法读取，不能安全修改。";
const UNAVAILABLE: &str = "启动项管理暂不可用，请重新打开工具。";

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

struct Manager<P> {
    platform: P,
    directory: PathBuf,
    visible: HashMap<String, Entry>,
}

impl<P: Platform> Manager<P> {
    fn new(platform: P, directory: PathBuf) -> Self {
        Self {
            platform,
            directory,
            visible: HashMap::new(),
        }
    }

    fn read(&self) -> Result<(Scan, Records)> {
        let mut scan = self.platform.scan()?;
        let records = backups::read_records(&self.directory, &mut scan.warnings)?;
        Ok((scan, records))
    }

    fn snapshot(&mut self) -> Result<Value> {
        let (scan, records) = self.read()?;
        let mut visible = HashMap::new();
        let mut rows = Vec::new();
        for entry in scan.entries {
            let id = entry.id();
            let (status, reason) = if records.broken.contains(&id) {
                (entry.status, Some(BAD_BACKUP))
            } else {
                entry.state(scan.modern, records.backups.get(&id), false)
            };
            rows.push(entry.display(&id, status, reason));
            visible.insert(id, entry);
        }
        // On Win7 disabled Run and Startup-folder items exist only in our v1 backups.
        // Missing tasks must never be recreated from a saved definition.
        for (id, backup) in records.backups {
            if visible.contains_key(&id)
                || !matches!(backup.change, Change::Run | Change::File { .. })
            {
                continue;
            }
            let item = backup.item;
            let (status, reason) = if scan.incomplete.contains(&item.source_key()) {
                (
                    Status::Unknown,
                    Some("此来源未完整扫描，暂时无法确认原位置可恢复。"),
                )
            } else {
                item.state(scan.modern, None, true)
            };
            rows.push(item.display(&id, status, reason));
            visible.insert(id, item);
        }
        self.visible = visible;
        Ok(json!({"entries": rows, "warnings": scan.warnings}))
    }

    fn set_enabled(&mut self, id: &str, enabled: bool) -> Result<Value> {
        let displayed = self.visible.get(id).context("启动项已失效，请刷新列表。")?;
        let (scan, records) = self.read()?;
        ensure!(!records.broken.contains(id), "{}", BAD_BACKUP);
        let actual = scan.entries.iter().find(|entry| entry.id() == id);
        let backup = records.backups.get(id);
        let entry = actual
            .or_else(|| backup.map(|record| &record.item))
            .context(CONFLICT)?;
        ensure!(displayed.unchanged(entry), "{}", CONFLICT);
        let absent = actual.is_none();
        if absent {
            ensure!(
                !scan.incomplete.contains(&entry.source_key()),
                "此来源未完整扫描，无法安全恢复。"
            );
            ensure!(
                matches!(
                    backup.map(|record| &record.change),
                    Some(Change::Run | Change::File { .. })
                ),
                "{}",
                CONFLICT
            );
        }
        let (status, reason) = entry.state(scan.modern, backup, absent);
        if let Some(reason) = reason {
            bail!("{}", reason);
        }
        ensure!((status == Status::Enabled) != enabled, "{}", CONFLICT);
        if entry.source == Source::Task {
            let task = entry.manageable_task().context(CONFLICT)?;
            if !enabled && backup.is_none() {
                backups::save(&self.directory, entry, Change::Task)?;
            }
            self.platform.modify(
                json!({"action":"setTaskEnabled", "ref":task, "enabled":enabled}),
                false,
            )?;
        } else if scan.modern && !absent {
            self.change_approval(entry, backup, enabled)?;
        } else if entry.source == Source::Run {
            let run = entry.run.as_ref().context(CONFLICT)?;
            let request = if enabled {
                ensure!(
                    absent && matches!(backup.map(|b| &b.change), Some(Change::Run)),
                    "{}",
                    CONFLICT
                );
                json!({"action":"restoreRun", "ref":run, "value":run.value, "expected":null})
            } else {
                if backup.is_none() {
                    backups::save(&self.directory, entry, Change::Run)?;
                }
                json!({"action":"deleteRun", "ref":run, "expected":run.value})
            };
            self.platform
                .modify(request, run.scope == "machine" && run.view == "32")?;
        } else {
            ensure!(
                entry.source == Source::Folder && enabled == absent,
                "{}",
                CONFLICT
            );
            backups::change_file(&self.directory, &scan, entry, backup, enabled)?;
        }
        let cleanup_failed = enabled
            && backup.is_some_and(|record| backups::clear(&self.directory, record).is_err());
        let mut snapshot = self
            .snapshot()
            .context("启动配置已修改，但未能刷新列表。请重新扫描确认状态。")?;
        if cleanup_failed {
            if let Some(warnings) = snapshot["warnings"].as_array_mut() {
                warnings.push(json!("启动项已恢复，但备份文件未能清理。"));
            }
        }
        Ok(snapshot)
    }

    fn change_approval(&self, entry: &Entry, backup: Option<&Backup>, enabled: bool) -> Result<()> {
        let approval = entry.approval.as_ref().context(CONFLICT)?;
        let value = match backup {
            Some(Backup {
                change: Change::Approval { replacement },
                item,
                ..
            }) if enabled => {
                ensure!(
                    approval.value.as_ref() == Some(replacement),
                    "{}",
                    BACKUP_CONFLICT
                );
                item.approval
                    .as_ref()
                    .context(BACKUP_CONFLICT)?
                    .value
                    .clone()
            }
            Some(Backup {
                change: Change::Approval { replacement },
                ..
            }) => Some(replacement.clone()),
            Some(_) => bail!("{}", BACKUP_CONFLICT),
            None => {
                let value = approval_value(approval.value.as_ref(), enabled);
                if !enabled {
                    backups::save(
                        &self.directory,
                        entry,
                        Change::Approval {
                            replacement: value.clone(),
                        },
                    )?;
                }
                Some(value)
            }
        };
        let action = if value.is_some() {
            "setApproval"
        } else {
            "deleteApproval"
        };
        self.platform.modify(json!({
            "action": action, "ref": approval.reference, "expected": approval.value, "value": value,
            "expectedRun": entry.run.as_ref().map(|run| &run.value),
        }), false)
    }
}

#[derive(Clone)]
struct Location {
    path: Option<String>,
    application: Option<String>,
    command: String,
    location: String,
}

static STARTUP: Lazy<Mutex<Manager<Windows>>> = Lazy::new(|| {
    Mutex::new(Manager::new(
        Windows,
        crate::data_dir().join("startup-backups"),
    ))
});
static SERVICES: Lazy<RwLock<HashMap<String, Location>>> = Lazy::new(Default::default);
static SERVICE_SCAN: Mutex<()> = Mutex::new(());

fn scan_services() -> Result<Value> {
    let _scan = SERVICE_SCAN.lock().map_err(|_| anyhow!(UNAVAILABLE))?;
    let mut snapshot = platform::services()?;
    let object = snapshot
        .as_object_mut()
        .context("无法解析 Windows 服务。")?;
    let icons = object.remove("applicationIcons").unwrap_or(Value::Null);
    let entries = object
        .get("entries")
        .and_then(Value::as_array)
        .context("服务列表无效。")?;
    let mut services = HashMap::new();
    for entry in entries {
        let id = entry["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .context("Windows 服务标识无效。")?;
        services.insert(
            id.to_owned(),
            Location {
                path: entry["targetPath"].as_str().map(str::to_owned),
                application: icons[id]["path"].as_str().map(str::to_owned),
                command: entry["command"].as_str().unwrap_or_default().to_owned(),
                location: entry["location"].as_str().unwrap_or_default().to_owned(),
            },
        );
    }
    *SERVICES.write().map_err(|_| anyhow!(UNAVAILABLE))? = services;
    Ok(snapshot)
}

fn lookup(id: &str) -> Result<Option<Location>> {
    ensure!(valid_id(id), "无效的启动项。");
    if let Some(service) = SERVICES.read().map_err(|_| anyhow!(UNAVAILABLE))?.get(id) {
        return Ok(Some(service.clone()));
    }
    let manager = STARTUP.lock().map_err(|_| anyhow!(UNAVAILABLE))?;
    Ok(manager.visible.get(id).map(|entry| Location {
        path: entry.target().map(str::to_owned),
        application: None,
        command: entry.command.clone(),
        location: entry.location.clone(),
    }))
}

pub fn reveal_path(id: &str) -> Result<PathBuf> {
    let path = lookup(id)?
        .and_then(|item| item.path)
        .context("没有可定位的本地文件。")?;
    let path = path.replace('/', "\\");
    ensure!(icons::local_path(&path), "没有可定位的本地文件。");
    let path = PathBuf::from(path);
    ensure!(path.is_file(), "该文件不存在或无法访问。");
    Ok(path)
}

pub fn copy_text(id: &str, field: &str) -> Result<String> {
    let entry = lookup(id)?.context("没有可复制的内容。")?;
    let text = match field {
        "command" => entry.command,
        "location" => entry.location,
        _ => bail!("无效的复制字段。"),
    };
    ensure!(!text.trim().is_empty(), "没有可复制的内容。");
    Ok(text)
}

pub fn handle(method: &str, args: &[Value]) -> Result<Value> {
    let identifier = || {
        args.first()
            .and_then(Value::as_str)
            .filter(|id| valid_id(id))
            .context("无效的启动项。")
    };
    match method {
        "scan" => STARTUP.lock().map_err(|_| anyhow!(UNAVAILABLE))?.snapshot(),
        "services" => scan_services(),
        "icon" => {
            let Some(entry) = lookup(identifier()?)? else {
                return Ok(Value::Null);
            };
            Ok(json!(icons::get(
                entry.application.as_deref(),
                entry.path.as_deref()
            )))
        }
        "enabled" => {
            let id = identifier()?;
            let enabled = args
                .get(1)
                .and_then(Value::as_bool)
                .context("无效的启动状态。")?;
            ensure!(
                !SERVICES
                    .read()
                    .map_err(|_| anyhow!(UNAVAILABLE))?
                    .contains_key(id),
                "Windows 服务仅供查看。"
            );
            STARTUP
                .lock()
                .map_err(|_| anyhow!(UNAVAILABLE))?
                .set_enabled(id, enabled)
        }
        _ => bail!("无效的启动项操作。"),
    }
}

#[cfg(test)]
mod tests;

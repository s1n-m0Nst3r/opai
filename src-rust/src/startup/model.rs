use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

use super::{digest, valid_id, BACKUP_CONFLICT};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Source {
    Run,
    RunOnce,
    Folder,
    Task,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Status {
    Enabled,
    Disabled,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct RegistryValue {
    pub kind: String,
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Run {
    pub scope: String,
    pub view: String,
    pub name: String,
    pub value: RegistryValue,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct ApprovalRef {
    pub scope: String,
    pub view: String,
    pub name: String,
    pub source: Source,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Approval {
    #[serde(rename = "ref")]
    pub reference: ApprovalRef,
    pub readable: bool,
    pub value: Option<RegistryValue>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct StartupFile {
    pub path: String,
    pub directory: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Task {
    pub path: String,
    pub enabled: bool,
    pub fingerprint: String,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub name: String,
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub source: Source,
    pub scope: String,
    pub command: String,
    pub location: String,
    pub target_path: Option<String>,
    pub trigger: Option<String>,
    pub status: Status,
    pub run: Option<Run>,
    pub approval: Option<Approval>,
    pub file: Option<StartupFile>,
    pub task: Option<Task>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum Change {
    Approval {
        replacement: RegistryValue,
    },
    Run,
    File {
        #[serde(rename = "dataFile")]
        data_file: String,
        digest: String,
    },
    Task,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Backup {
    pub version: u8,
    pub id: String,
    pub item: Entry,
    #[serde(flatten)]
    pub change: Change,
}

impl Entry {
    /// Same compact JSON key and UTF-8 digest as the original v1 backup files.
    pub fn id(&self) -> String {
        let key = match (&self.source, &self.run) {
            (Source::Task, _) => json!(["task", self.location.to_lowercase()]),
            (_, Some(run)) => json!([self.source, self.scope, run.view, run.name.to_lowercase()]),
            (Source::Folder, _) => json!([self.source, self.scope, self.name.to_lowercase()]),
            _ => json!([
                self.source,
                self.scope,
                self.location.to_lowercase(),
                self.name.to_lowercase()
            ]),
        };
        digest(key.to_string().as_bytes())
    }

    pub fn same_source(&self, other: &Self) -> bool {
        self.id() == other.id()
            && self.command == other.command
            && self.location == other.location
            && self.file == other.file
            && self.run == other.run
    }

    pub fn unchanged(&self, actual: &Self) -> bool {
        self.same_source(actual)
            && self.status == actual.status
            && self.target_path == actual.target_path
            && self.approval == actual.approval
            && self.task == actual.task
    }

    pub fn target(&self) -> Option<&str> {
        self.target_path
            .as_deref()
            .or_else(|| self.file.as_ref().map(|file| file.path.as_str()))
    }

    pub fn source_key(&self) -> String {
        match &self.run {
            Some(run) => format!("{}:{}:run", self.scope, run.view),
            None => format!("{}:folder", self.scope),
        }
    }

    pub fn manageable_task(&self) -> Option<&Task> {
        let task = self.task.as_ref()?;
        let path = task.path.strip_prefix('\\')?;
        let mut parts = path.split('\\');
        let namespace = parts.next()?;
        if task.reason.is_some()
            || task.path != self.location
            || namespace.eq_ignore_ascii_case("Microsoft")
            || namespace.eq_ignore_ascii_case("Windows")
            || path.contains(['/', ':', '\0'])
            || path.split('\\').any(|part| matches!(part, "" | "." | ".."))
            || !valid_id(&task.fingerprint)
        {
            return None;
        }
        Some(task)
    }

    pub fn valid_run(&self) -> bool {
        self.run.as_ref().is_some_and(|run| {
            run.scope == self.scope
                && run.name == self.name
                && matches!(run.view.as_str(), "default" | "32" | "64")
                && matches!(run.value.kind.as_str(), "String" | "ExpandString")
                && run.value.value == self.command
        })
    }

    pub fn display(&self, id: &str, status: Status, reason: Option<&str>) -> Value {
        json!({
            "id": id, "name": self.name, "displayName": self.display_name,
            "description": self.description, "source": self.source, "scope": self.scope,
            "command": self.command, "location": self.location, "targetPath": self.target_path,
            "status": status, "canToggle": reason.is_none(), "reason": reason, "trigger": self.trigger
        })
    }

    /// Use the same decision for display and for the fresh scan immediately before mutation.
    pub fn state<'a>(
        &'a self,
        modern: bool,
        backup: Option<&Backup>,
        absent: bool,
    ) -> (Status, Option<&'a str>) {
        match self.source {
            Source::RunOnce => return (self.status, Some("一次性启动项，仅供查看。")),
            Source::Task => {
                let Some(task) = self.manageable_task().filter(|_| !absent) else {
                    let reason = self
                        .task
                        .as_ref()
                        .and_then(|t| t.reason.as_deref())
                        .unwrap_or("无法确认是可管理的第三方计划任务，仅供查看。");
                    return (self.status, Some(reason));
                };
                let status = if task.enabled {
                    Status::Enabled
                } else {
                    Status::Disabled
                };
                if let Some(record) = backup {
                    if !matches!(record.change, Change::Task)
                        || record.item.task.as_ref().map(|t| &t.fingerprint)
                            != Some(&task.fingerprint)
                    {
                        return (status, Some(BACKUP_CONFLICT));
                    }
                }
                return (status, None);
            }
            Source::Run if !self.valid_run() => {
                return (self.status, Some("此注册表值类型不支持修改。"))
            }
            Source::Run if self.command.trim().is_empty() => {
                return (self.status, Some("启动命令为空，仅供查看。"))
            }
            Source::Folder if self.file.is_none() || self.scope == "unknown" => {
                return (self.status, Some("未能确认启动文件夹位置。"))
            }
            _ => {}
        }
        if absent {
            return (Status::Disabled, None);
        }
        if !modern {
            let conflict = backup.is_some_and(|original| {
                matches!(original.change, Change::Approval { .. })
                    || !self.same_source(&original.item)
            });
            return (Status::Enabled, conflict.then_some(BACKUP_CONFLICT));
        }
        let status = self
            .approval
            .as_ref()
            .filter(|a| a.readable)
            .map(|a| approval_status(a.value.as_ref()))
            .unwrap_or(Status::Unknown);
        if status == Status::Unknown {
            return (status, Some("无法确认系统开关状态，暂不可修改。"));
        }
        if let Some(original) = backup {
            let Change::Approval { replacement } = &original.change else {
                return (status, Some(BACKUP_CONFLICT));
            };
            let current = self.approval.as_ref().and_then(|a| a.value.as_ref());
            let previous = original
                .item
                .approval
                .as_ref()
                .and_then(|a| a.value.as_ref());
            if !self.same_source(&original.item)
                || (current != previous && current != Some(replacement))
            {
                return (status, Some(BACKUP_CONFLICT));
            }
        }
        (status, None)
    }
}

pub(super) fn valid_filename(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains([':', '/', '\\', '"', '<', '>', '?', '*', '|'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !matches!(
        base.as_bytes(),
        [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
    )
}

impl Backup {
    pub fn valid(&self, id: &str) -> bool {
        let item = &self.item;
        if self.version != 1
            || self.id != id
            || item.id() != id
            || item.name.is_empty()
            || !matches!(item.scope.as_str(), "machine" | "user" | "unknown")
        {
            return false;
        }
        if item.source == Source::Task {
            return matches!(self.change, Change::Task)
                && item.manageable_task().is_some_and(|t| t.enabled);
        }
        if item.scope == "unknown" {
            return false;
        }
        match item.source {
            Source::Run if item.valid_run() => {}
            Source::Folder
                if item.run.is_none() && item.file.is_some() && valid_filename(&item.name) => {}
            _ => return false,
        }
        match &self.change {
            Change::Task => false,
            Change::Run => item.source == Source::Run,
            Change::File { data_file, digest } => {
                item.source == Source::Folder
                    && valid_id(digest)
                    && data_file
                        .strip_suffix(".startup-file")
                        .is_some_and(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok())
            }
            Change::Approval { replacement } => {
                let Some(approval) = &item.approval else {
                    return false;
                };
                let reference = &approval.reference;
                let view_matches = match &item.run {
                    Some(run) => reference.view == run.view,
                    None => {
                        reference.view == "default"
                            || (item.scope == "machine" && reference.view == "64")
                    }
                };
                approval.readable
                    && reference.source == item.source
                    && reference.scope == item.scope
                    && reference.name == item.name
                    && view_matches
                    && approval_status(approval.value.as_ref()) == Status::Enabled
                    && approval_status(Some(replacement)) == Status::Disabled
            }
        }
    }
}

fn approval_flag(value: &RegistryValue) -> Option<u8> {
    if value.kind != "Binary" || value.value.len() != 16 {
        return None;
    }
    let bytes = STANDARD.decode(&value.value).ok()?;
    if bytes.len() == 12 && bytes[1..4] == [0, 0, 0] {
        Some(bytes[0])
    } else {
        None
    }
}

pub(super) fn approval_status(value: Option<&RegistryValue>) -> Status {
    let Some(value) = value else {
        return Status::Enabled;
    };
    match approval_flag(value) {
        Some(2 | 6) => Status::Enabled,
        Some(3 | 7) => Status::Disabled,
        _ => Status::Unknown,
    }
}

pub(super) fn approval_value(previous: Option<&RegistryValue>, enabled: bool) -> RegistryValue {
    let mut bytes = [0u8; 12];
    bytes[0] = (previous.and_then(approval_flag).unwrap_or(2) & !1) | u8::from(!enabled);
    if !enabled {
        // StartupApproved stores a little-endian Windows FILETIME after the four-byte flag.
        let elapsed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let ticks = 116_444_736_000_000_000u64 + (elapsed.as_nanos() / 100) as u64;
        bytes[4..].copy_from_slice(&ticks.to_le_bytes());
    }
    RegistryValue {
        kind: "Binary".into(),
        value: STANDARD.encode(bytes),
    }
}

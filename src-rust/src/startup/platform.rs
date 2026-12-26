use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

use super::model::Entry;

const QUERY: &str = include_str!("../../windows/startup-query.ps1");

#[derive(Clone, Default, Deserialize)]
pub(super) struct Scan {
    pub entries: Vec<Entry>,
    pub warnings: Vec<String>,
    #[serde(default)]
    pub incomplete: Vec<String>,
    #[serde(default)]
    pub modern: bool,
    #[serde(default)]
    pub folders: HashMap<String, Option<String>>,
    #[serde(rename = "needsRegistry32", default)]
    needs_registry32: bool,
}

pub(super) trait Platform {
    fn scan(&self) -> Result<Scan>;
    fn modify(&self, request: Value, view32: bool) -> Result<()>;
}

pub(super) struct Windows;

fn invoke(request: Value, view32: bool) -> Result<Value> {
    crate::powershell_view(QUERY, &request, view32).map_err(|error| {
        match error.to_string().as_str() {
            "ACCESS_DENIED" => anyhow!("没有权限修改该启动项。可使用有权限的账户重新打开工具。"),
            "CONFLICT" => anyhow!("启动项或其启停状态已变化，请刷新后重试。"),
            "INVALID_REFERENCE" => anyhow!("启动项位置无效。"),
            "INVALID_VALUE" => anyhow!("启动项的原始值或类型无效。"),
            "PROTECTED_TASK" => anyhow!("Microsoft 或 Windows 计划任务仅供查看。"),
            "REGISTRY_VIEW_UNAVAILABLE" => anyhow!("无法访问所需的注册表视图。"),
            "SERVICE_QUERY_FAILED" => {
                anyhow!("无法读取 Windows 服务，请检查 WMI 服务及当前账户的查询权限。")
            }
            "TASK_STATE_UNCONFIRMED" => anyhow!("无法确认计划任务修改后的状态，请刷新后检查。"),
            "UNSUPPORTED_MUTATION" => anyhow!("当前 Windows 版本不支持此启动项操作。"),
            _ => error,
        }
    })
}

pub(super) fn services() -> Result<Value> {
    invoke(json!({"action": "scanServices"}), false)
}

fn read(action: &str, view32: bool) -> Result<Scan> {
    let response = invoke(json!({ "action": action }), view32)?;
    serde_json::from_value(response).context("无法解析 Windows 启动项查询结果。")
}

impl Scan {
    fn merge(&mut self, other: Scan) {
        self.entries.extend(other.entries);
        self.warnings.extend(other.warnings);
        self.incomplete.extend(other.incomplete);
    }
}

impl Platform for Windows {
    fn scan(&self) -> Result<Scan> {
        let tasks = std::thread::spawn(|| read("scanTasks", false));
        let primary = read("scan", false);
        let secondary = tasks.join();
        let mut scan = primary?;
        if let Ok(Ok(tasks)) = secondary {
            scan.merge(tasks);
        } else {
            scan.warnings
                .push("无法读取计划任务；注册表和启动文件夹的查询结果仍可使用。".into());
        }
        // Windows 7 running CLR 2 cannot open both registry views in the same process.
        if scan.needs_registry32 {
            if let Ok(extra) = read("scanRegistry32", true) {
                scan.merge(extra);
            } else {
                scan.warnings
                    .push("无法读取 32 位系统启动注册表；这部分启动项未完整列出。".into());
                scan.incomplete.push("machine:32:run".into());
            }
        }
        let mut seen = HashSet::new();
        scan.warnings.retain(|message| seen.insert(message.clone()));
        Ok(scan)
    }

    fn modify(&self, request: Value, view32: bool) -> Result<()> {
        invoke(request, view32).map(|_| ())
    }
}

use crate::{cleanup, dependencies, hosts, platform, ports, startup};
use anyhow::{bail, ensure, Context, Result};
use rfd::FileDialog;
use serde_json::{json, Value};
use std::{
    ffi::OsStr,
    os::windows::ffi::OsStrExt,
    path::Path,
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
};
use windows_sys::Win32::{
    Foundation::GlobalFree,
    System::{
        DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
        Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
    },
    UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
};

pub static DIRTY: AtomicBool = AtomicBool::new(false);

pub fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain(Some(0)).collect()
}

fn clipboard(hwnd: isize, text: &str) -> Result<()> {
    let data = wide(text);
    unsafe {
        ensure!(OpenClipboard(hwnd) != 0, "剪贴板正被占用。");
        let mem = GlobalAlloc(GMEM_MOVEABLE, data.len() * 2);
        let ptr = if mem.is_null() {
            std::ptr::null_mut()
        } else {
            GlobalLock(mem)
        };
        if !ptr.is_null() {
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr.cast::<u16>(), data.len());
            GlobalUnlock(mem);
        }
        // Ownership transfers to Windows only on a successful SetClipboardData.
        let ok = !ptr.is_null() && EmptyClipboard() != 0 && SetClipboardData(13, mem as isize) != 0;
        if !ok && !mem.is_null() {
            GlobalFree(mem);
        }
        CloseClipboard();
        ensure!(ok, "无法写入剪贴板。");
    }
    Ok(())
}

fn explorer(path: &Path, select: bool) -> Result<Value> {
    ensure!(
        path.is_absolute() && path.try_exists()?,
        "目标文件或目录不存在。"
    );
    let mut cmd = Command::new(platform::windows_dir().join("explorer.exe"));
    if select {
        cmd.arg("/select,");
    }
    cmd.arg(path).spawn().context("无法打开文件资源管理器。")?;
    Ok(Value::Null)
}

pub fn busy() -> bool {
    dependencies::is_busy() || cleanup::is_busy()
}

fn elevate(hwnd: isize, area: &str, args: &[Value]) -> Result<Value> {
    ensure!(!busy(), "请先等待当前任务结束。");
    if area == "hosts" {
        hosts::Store::system().handle("elevate", args)?;
    } else {
        ensure!(!DIRTY.load(Ordering::SeqCst), "请先保存或放弃 Hosts 修改。");
    }
    let result = unsafe {
        ShellExecuteW(
            hwnd,
            wide("runas").as_ptr(),
            wide(std::env::current_exe()?).as_ptr(),
            wide("--elevated").as_ptr(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    ensure!(
        result as usize > 32,
        "未能以管理员身份重启，可能取消了 Windows 授权。"
    );
    Ok(Value::Null)
}

fn dispatch(hwnd: isize, method: &str, args: &[Value]) -> Result<Value> {
    let (area, action) = method.split_once(':').context("无效的操作。")?;
    let arg = |i: usize| {
        args.get(i)
            .and_then(Value::as_str)
            .context("缺少操作参数。")
    };
    match (area, action) {
        ("ports", _) => ports::handle(action, args),
        ("hosts" | "cleanup", "elevate") => elevate(hwnd, area, args),
        ("hosts", "reveal") => explorer(&hosts::Store::system().path, true),
        ("hosts", _) => hosts::Store::system().handle(action, args),
        ("startup", "reveal") => explorer(&startup::reveal_path(arg(0)?)?, true),
        ("startup", "copy") => {
            clipboard(hwnd, &startup::copy_text(arg(0)?, arg(1)?)?)?;
            Ok(Value::Null)
        }
        ("startup", _) => startup::handle(action, args),
        ("dependencies", "browse") => {
            let mut dialog = FileDialog::new();
            if let Ok(dir) = arg(0) {
                let dir = Path::new(dir);
                if dir.is_dir() {
                    dialog = dialog.set_directory(dir);
                }
            }
            Ok(json!(if arg(1).ok() == Some("file") {
                dialog.pick_file()
            } else {
                dialog.pick_folder()
            }))
        }
        ("dependencies", "open") => {
            let path = Path::new(arg(0)?);
            ensure!(dependencies::can_open(path), "请选择已完成的复制目录。");
            explorer(path, false)
        }
        ("dependencies", _) => dependencies::handle(action, args),
        ("cleanup", "reveal") => explorer(Path::new(arg(0)?), true),
        ("cleanup", "browse") => {
            let dialog = FileDialog::new();
            Ok(match arg(0)? {
                "directories" => json!(dialog.pick_folders()),
                "file" => json!(dialog.add_filter("ZIP 备份", &["zip"]).pick_file()),
                "save" => json!(dialog
                    .add_filter("ZIP 备份", &["zip"])
                    .set_file_name(format!(
                        "opai-backup-{}.zip",
                        chrono::Utc::now().format("%Y-%m-%d")
                    ))
                    .save_file()),
                _ => bail!("无效的目录选择方式。"),
            })
        }
        ("cleanup", _) => cleanup::handle(action, args),
        _ => bail!("未知操作。"),
    }
}

pub fn respond(hwnd: isize, method: &str, args: &[Value]) -> Value {
    match dispatch(hwnd, method, args) {
        Ok(data) => json!({"ok":true,"data":data}),
        Err(error) => {
            let code = if method.starts_with("hosts:") {
                hosts::error_code(&error)
            } else {
                match error
                    .downcast_ref::<std::io::Error>()
                    .map(std::io::Error::kind)
                {
                    Some(std::io::ErrorKind::PermissionDenied) => "permission",
                    Some(std::io::ErrorKind::NotFound) => "not-found",
                    _ => "unknown",
                }
            };
            let message = if method.starts_with("hosts:") && code == "permission" {
                "没有权限访问 hosts 文件，请以管理员身份重新启动 opai。".to_owned()
            } else {
                error.to_string()
            };
            json!({"ok":false,"error":message,"code":code})
        }
    }
}

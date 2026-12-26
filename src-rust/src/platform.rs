use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::{
    env,
    io::{Read, Write},
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Command, Stdio},
    thread,
    time::Duration,
};
use wait_timeout::ChildExt;

pub fn data_dir() -> PathBuf {
    #[cfg(debug_assertions)]
    if let Some(dir) = env::var_os("OPAI_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        return dir;
    }
    PathBuf::from(env::var_os("APPDATA").expect("缺少 APPDATA 环境变量")).join("opai")
}

pub fn windows_dir() -> PathBuf {
    PathBuf::from(env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
}

pub fn system_dir(view32: bool) -> PathBuf {
    let wow = cfg!(target_pointer_width = "32") && env::var_os("PROCESSOR_ARCHITEW6432").is_some();
    windows_dir().join(if view32 && cfg!(target_pointer_width = "64") {
        "SysWOW64"
    } else if !view32 && wow {
        "Sysnative"
    } else {
        "System32"
    })
}

pub fn powershell(script: &str, request: &Value) -> Result<Value> {
    powershell_view(script, request, false)
}

// A fixed launcher keeps paths, registry data and user input out of the command line.
pub fn powershell_view(script: &str, request: &Value, view32: bool) -> Result<Value> {
    const LOADER: &str = r#"$ErrorActionPreference = 'Stop'
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
$script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
& ([ScriptBlock]::Create($script)) $request"#;
    const MAX: u64 = 16 * 1024 * 1024;
    let command = STANDARD.encode(
        LOADER
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    let input = format!(
        "{}\n{}",
        STANDARD.encode(serde_json::to_vec(request)?),
        STANDARD.encode(script.trim_start_matches('\u{feff}'))
    );
    let mut child = Command::new(system_dir(view32).join(r"WindowsPowerShell\v1.0\powershell.exe"))
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &command,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .spawn()
        .context("无法运行 Windows PowerShell。")?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let writer = thread::spawn(move || stdin.write_all(input.as_bytes()));
    let reader = thread::spawn(move || {
        let mut buffer = Vec::new();
        stdout
            .take(MAX + 1)
            .read_to_end(&mut buffer)
            .map(|_| buffer)
    });
    if child.wait_timeout(Duration::from_secs(60))?.is_none() {
        let _ = child.kill();
        let _ = child.wait();
        bail!("Windows 系统查询超时。");
    }
    writer
        .join()
        .map_err(|_| anyhow::anyhow!("系统请求写入失败。"))??;
    let buffer = reader
        .join()
        .map_err(|_| anyhow::anyhow!("系统查询读取失败。"))??;
    ensure!((buffer.len() as u64) <= MAX, "系统返回的数据过大。");
    let mut value: Value =
        serde_json::from_slice(buffer.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&buffer))
            .context("Windows PowerShell 返回的数据无效。")?;
    if value["ok"] != true {
        bail!(
            "{}",
            value["error"].as_str().unwrap_or("Windows 系统操作失败。")
        );
    }
    Ok(value["data"].take())
}

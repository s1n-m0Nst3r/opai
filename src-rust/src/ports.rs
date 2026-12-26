use anyhow::{bail, ensure, Context, Result};
use chrono::Utc;
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    mem::{size_of, zeroed},
    net::{Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::Mutex,
};
use windows_sys::Win32::{
    Foundation::{
        ERROR_INSUFFICIENT_BUFFER, ERROR_NOT_SUPPORTED, ERROR_NO_DATA, FILETIME,
        INVALID_HANDLE_VALUE,
    },
    NetworkManagement::IpHelper::*,
    Networking::WinSock::{AF_INET, AF_INET6},
    System::{
        Diagnostics::ToolHelp::*,
        Threading::{
            GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_TERMINATE,
        },
    },
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    id: String,
    protocol: &'static str,
    port: u16,
    local_address: String,
    remote_address: Option<String>,
    state: &'static str,
    pid: u32,
    process_name: String,
    can_terminate: bool,
    termination_blocked_reason: Option<&'static str>,
    #[serde(skip)]
    started: Option<u64>,
}

static LATEST: Lazy<Mutex<HashMap<String, Connection>>> = Lazy::new(Default::default);

fn processes() -> Result<(HashMap<u32, String>, HashSet<u32>)> {
    let mut names = HashMap::new();
    let mut parents = HashMap::new();
    unsafe {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        ensure!(raw != INVALID_HANDLE_VALUE, "无法读取进程名称。");
        let _snapshot = OwnedHandle::from_raw_handle(raw as _);
        let mut item: PROCESSENTRY32W = zeroed();
        item.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(raw, &mut item);
        while ok != 0 {
            let length = item
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(item.szExeFile.len());
            names.insert(
                item.th32ProcessID,
                String::from_utf16_lossy(&item.szExeFile[..length]),
            );
            parents.insert(item.th32ProcessID, item.th32ParentProcessID);
            ok = Process32NextW(raw, &mut item);
        }
    }
    let me = std::process::id();
    let mut own = HashSet::from([me]);
    loop {
        let before = own.len();
        for (&child, parent) in &parents {
            if own.contains(parent) {
                own.insert(child);
            }
        }
        if before == own.len() {
            break;
        }
    }
    if let Some(parent) = parents.get(&me) {
        own.insert(*parent);
    }
    Ok((names, own))
}

fn process_handle(pid: u32, access: u32) -> Option<OwnedHandle> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | access, 0, pid);
        (handle != 0).then(|| OwnedHandle::from_raw_handle(handle as _))
    }
}

fn started_at(handle: &OwnedHandle) -> Option<u64> {
    unsafe {
        let mut start: FILETIME = zeroed();
        let mut exit = zeroed();
        let mut kernel = zeroed();
        let mut user = zeroed();
        let ok = GetProcessTimes(
            handle.as_raw_handle() as _,
            &mut start,
            &mut exit,
            &mut kernel,
            &mut user,
        );
        (ok != 0)
            .then_some((u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime))
    }
}

fn v4(address: u32, port: u32) -> SocketAddr {
    SocketAddrV4::new(
        Ipv4Addr::from(address.to_ne_bytes()),
        u16::from_be(port as u16),
    )
    .into()
}

fn v6(address: [u8; 16], port: u32, scope: u32) -> SocketAddr {
    SocketAddrV6::new(
        Ipv6Addr::from(address),
        u16::from_be(port as u16),
        0,
        u32::from_be(scope),
    )
    .into()
}

/// # Safety
/// Implementations must be DWORD-aligned, integer-only rows matching the
/// exact IP Helper owner-PID table selected by FAMILY and TCP.
unsafe trait OwnerRow: Copy {
    const FAMILY: u16;
    const TCP: bool;
}

unsafe impl OwnerRow for MIB_TCPROW_OWNER_PID {
    const FAMILY: u16 = AF_INET;
    const TCP: bool = true;
}
unsafe impl OwnerRow for MIB_TCP6ROW_OWNER_PID {
    const FAMILY: u16 = AF_INET6;
    const TCP: bool = true;
}
unsafe impl OwnerRow for MIB_UDPROW_OWNER_PID {
    const FAMILY: u16 = AF_INET;
    const TCP: bool = false;
}
unsafe impl OwnerRow for MIB_UDP6ROW_OWNER_PID {
    const FAMILY: u16 = AF_INET6;
    const TCP: bool = false;
}

// A socket may open between the size query and the call returning the table.
fn socket_table<T: OwnerRow>() -> Result<Vec<T>> {
    let mut words = vec![0u32; 1024];
    for _ in 0..5 {
        let mut bytes = (words.len() * size_of::<u32>()) as u32;
        let buffer = words.as_mut_ptr().cast();
        let status = unsafe {
            if T::TCP {
                GetExtendedTcpTable(
                    buffer,
                    &mut bytes,
                    0,
                    T::FAMILY.into(),
                    TCP_TABLE_OWNER_PID_ALL,
                    0,
                )
            } else {
                GetExtendedUdpTable(
                    buffer,
                    &mut bytes,
                    0,
                    T::FAMILY.into(),
                    UDP_TABLE_OWNER_PID,
                    0,
                )
            }
        };
        match status {
            ERROR_INSUFFICIENT_BUFFER => {
                ensure!(bytes <= 64 * 1024 * 1024, "连接表过大。");
                words.resize(bytes.div_ceil(4) as usize, 0);
            }
            ERROR_NO_DATA | ERROR_NOT_SUPPORTED => return Ok(Vec::new()),
            0 => {
                let count = words[0] as usize;
                ensure!(
                    count <= (words.len() - 1) * 4 / size_of::<T>(),
                    "连接表格式无效。"
                );
                // OwnerRow guarantees the layout after the initial DWORD count.
                return Ok(unsafe {
                    std::slice::from_raw_parts(words.as_ptr().add(1).cast::<T>(), count)
                }
                .to_vec());
            }
            _ => bail!("无法读取连接表（Windows 错误 {status}）。"),
        }
    }
    bail!("连接变化过快，请刷新重试。")
}

fn snapshot() -> Result<(Vec<Connection>, Option<&'static str>)> {
    const STATES: [&str; 13] = [
        "BOUND",
        "CLOSED",
        "LISTENING",
        "SYN_SENT",
        "SYN_RECEIVED",
        "ESTABLISHED",
        "FIN_WAIT_1",
        "FIN_WAIT_2",
        "CLOSE_WAIT",
        "CLOSING",
        "LAST_ACK",
        "TIME_WAIT",
        "DELETE_TCB",
    ];
    let (names, own) = processes().unwrap_or_default();
    let warning = names
        .is_empty()
        .then_some("进程名称读取失败，仍可通过端口和 PID 查询。");
    let mut rows = Vec::new();
    let mut duplicates = HashMap::new();
    let mut created = HashMap::new();
    let mut add = |local: SocketAddr, remote: Option<SocketAddr>, state: u32, pid: u32| {
        if local.port() == 0 {
            return;
        }
        let protocol = match (remote.is_some(), local.is_ipv6()) {
            (true, true) => "TCP6",
            (true, false) => "TCP",
            (false, true) => "UDP6",
            (false, false) => "UDP",
        };
        let state = STATES.get(state as usize).copied().unwrap_or("UNKNOWN");
        let remote_address = remote
            .filter(|addr| !addr.ip().is_unspecified() || addr.port() != 0)
            .map(|addr| addr.to_string());
        let key = format!(
            "{protocol}|{local}|{}|{state}|{pid}",
            remote_address.as_deref().unwrap_or("*:*")
        );
        let duplicate = duplicates.entry(key.clone()).or_insert(0usize);
        let id = format!("{key}|{duplicate}");
        *duplicate += 1;
        let name = names.get(&pid).map(String::as_str).unwrap_or("未知进程");
        let started = *created
            .entry(pid)
            .or_insert_with(|| process_handle(pid, 0).as_ref().and_then(started_at));
        let reason = if pid <= 4 {
            Some("系统进程，无法结束")
        } else if own.contains(&pid) {
            Some("本工具进程，无法结束")
        } else if matches!(
            name.to_ascii_lowercase().as_str(),
            "system"
                | "registry"
                | "secure system"
                | "smss.exe"
                | "csrss.exe"
                | "wininit.exe"
                | "winlogon.exe"
                | "services.exe"
                | "lsass.exe"
        ) {
            Some("系统关键进程，无法结束")
        } else if started.is_none() || !names.contains_key(&pid) {
            Some("无法读取进程信息，请刷新后重试")
        } else {
            None
        };
        rows.push(Connection {
            id,
            protocol,
            port: local.port(),
            local_address: local.to_string(),
            remote_address,
            state,
            pid,
            process_name: name.to_owned(),
            can_terminate: reason.is_none(),
            termination_blocked_reason: reason,
            started,
        });
    };
    for row in socket_table::<MIB_TCPROW_OWNER_PID>()? {
        add(
            v4(row.dwLocalAddr, row.dwLocalPort),
            Some(v4(row.dwRemoteAddr, row.dwRemotePort)),
            row.dwState,
            row.dwOwningPid,
        );
    }
    for row in socket_table::<MIB_TCP6ROW_OWNER_PID>()? {
        add(
            v6(row.ucLocalAddr, row.dwLocalPort, row.dwLocalScopeId),
            Some(v6(row.ucRemoteAddr, row.dwRemotePort, row.dwRemoteScopeId)),
            row.dwState,
            row.dwOwningPid,
        );
    }
    for row in socket_table::<MIB_UDPROW_OWNER_PID>()? {
        add(
            v4(row.dwLocalAddr, row.dwLocalPort),
            None,
            0,
            row.dwOwningPid,
        );
    }
    for row in socket_table::<MIB_UDP6ROW_OWNER_PID>()? {
        add(
            v6(row.ucLocalAddr, row.dwLocalPort, row.dwLocalScopeId),
            None,
            0,
            row.dwOwningPid,
        );
    }
    rows.sort_by(|a, b| {
        (a.port, a.protocol, a.pid, &a.local_address).cmp(&(
            b.port,
            b.protocol,
            b.pid,
            &b.local_address,
        ))
    });
    Ok((rows, warning))
}

pub fn handle(method: &str, args: &[Value]) -> Result<Value> {
    let mut last = LATEST.lock().unwrap_or_else(|e| e.into_inner());
    match method {
        "scan" => {
            let (rows, warning) = snapshot()?;
            let result = json!({"connections": rows, "scannedAt": Utc::now(), "warning": warning});
            *last = rows.into_iter().map(|row| (row.id.clone(), row)).collect();
            Ok(result)
        }
        "terminate" => {
            let id = args
                .first()
                .and_then(Value::as_str)
                .context("无效的连接。")?;
            let selected = last
                .get(id)
                .filter(|row| row.can_terminate)
                .context("该进程无法结束，请刷新列表。")?;
            let handle = process_handle(selected.pid, PROCESS_TERMINATE)
                .context("进程已退出或没有操作权限。")?;
            ensure!(
                started_at(&handle) == selected.started
                    && snapshot()?.0.iter().any(|row| row.id == id
                        && row.can_terminate
                        && row.started == selected.started
                        && row.process_name == selected.process_name),
                "连接或进程已发生变化，请刷新后重试。"
            );
            ensure!(
                unsafe { TerminateProcess(handle.as_raw_handle() as _, 1) } != 0,
                "无法结束进程，请检查权限。"
            );
            last.clear();
            Ok(Value::Null)
        }
        _ => bail!("无效的端口操作。"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_tcp_and_udp_are_visible_and_protected() {
        let tcp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let udp = std::net::UdpSocket::bind("[::1]:0").unwrap();
        let (items, _) = snapshot().unwrap();
        for addr in [tcp.local_addr().unwrap(), udp.local_addr().unwrap()] {
            let row = items
                .iter()
                .find(|c| c.local_address == addr.to_string() && c.pid == std::process::id())
                .unwrap();
            assert!(!row.can_terminate);
            assert!(row.remote_address.is_none());
        }
    }
}

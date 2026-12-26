#![cfg_attr(not(test), windows_subsystem = "windows")]

mod cleanup;
mod dependencies;
mod desktop;
mod hosts;
mod platform;
mod ports;
mod startup;

use anyhow::{Context, Result};
use desktop::{wide, DIRTY};
use fs2::FileExt;
pub use platform::{data_dir, powershell, powershell_view};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    fs::{self, File, OpenOptions},
    sync::{
        atomic::{AtomicUsize, Ordering},
        OnceLock,
    },
    thread,
    time::Duration,
};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy},
    platform::windows::WindowExtWindows,
    window::{Icon, WindowBuilder},
};
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use wry::{http::Response, WebContext, WebViewBuilder};

const TITLE: &str = "opai 工具箱";
static PROXY: OnceLock<EventLoopProxy<Value>> = OnceLock::new();
static PENDING: AtomicUsize = AtomicUsize::new(0);
static WRITES: AtomicUsize = AtomicUsize::new(0);

fn send(data: Value) {
    if let Some(proxy) = PROXY.get() {
        let _ = proxy.send_event(data);
    }
}
pub fn emit(event: &str, data: Value) {
    send(json!({"event":event,"data":data}));
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    method: String,
    args: Vec<Value>,
}

fn receive(hwnd: isize, payload: String) {
    let Ok(Request { id, method, args }) = serde_json::from_str(&payload) else {
        return;
    };
    if method == "hosts:dirty" {
        DIRTY.store(args.first() == Some(&Value::Bool(true)), Ordering::SeqCst);
        send(json!({"id":id,"data":{"ok":true,"data":null}}));
        return;
    }
    if PENDING.fetch_add(1, Ordering::SeqCst) >= 32 {
        PENDING.fetch_sub(1, Ordering::SeqCst);
        send(
            json!({"id":id,"data":{"ok":false,"error":"当前操作过多，请稍后重试。","code":"busy"}}),
        );
        return;
    }
    let writing = matches!(
        method.as_str(),
        "hosts:save"
            | "hosts:elevate"
            | "startup:enabled"
            | "dependencies:start"
            | "cleanup:start"
            | "cleanup:elevate"
            | "cleanup:resolve-locks"
    );
    if writing {
        WRITES.fetch_add(1, Ordering::SeqCst);
    }
    let run = move || {
        let data = std::panic::catch_unwind(|| desktop::respond(hwnd, &method, &args))
            .unwrap_or_else(|_| json!({"ok":false,"code":"unknown","error":"操作失败，请重试。"}));
        let exit = method.ends_with(":elevate") && data["ok"] == true;
        send(json!({"id":id,"data":data}));
        if writing {
            WRITES.fetch_sub(1, Ordering::SeqCst);
        }
        PENDING.fetch_sub(1, Ordering::SeqCst);
        if exit {
            send(Value::Null);
        }
    };
    if thread::Builder::new().spawn(run).is_err() {
        PENDING.fetch_sub(1, Ordering::SeqCst);
        if writing {
            WRITES.fetch_sub(1, Ordering::SeqCst);
        }
        send(json!({"id":id,"data":{"ok":false,"error":"无法启动后台任务。","code":"resource"}}));
    }
}

fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    let path = if path == "/" { "/index.html" } else { path };
    include!(concat!(env!("OUT_DIR"), "/assets.rs"))
}

fn instance() -> Result<Option<File>> {
    fs::create_dir_all(data_dir())?;
    let f = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(data_dir().join("opai.lock"))?;
    let elevated = std::env::args_os().any(|arg| arg == "--elevated");
    for attempt in 0..=20 {
        match f.try_lock_exclusive() {
            Ok(()) => return Ok(Some(f)),
            Err(err) if err.raw_os_error() != Some(33) => return Err(err.into()),
            _ if elevated && attempt < 20 => thread::sleep(Duration::from_millis(250)),
            _ => break,
        }
    }
    unsafe {
        let old = FindWindowW(std::ptr::null(), wide(TITLE).as_ptr());
        if old != 0 {
            if IsIconic(old) != 0 {
                ShowWindow(old, SW_RESTORE);
            }
            SetForegroundWindow(old);
        }
    }
    Ok(None)
}

fn icon() -> Option<Icon> {
    let mut decoder = png::Decoder::new(&include_bytes!("../../resources/icon.png")[..]);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().ok()?;
    let mut rgba = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut rgba).ok()?;
    rgba.truncate(info.buffer_size());
    Icon::from_rgba(rgba, info.width, info.height).ok()
}

fn confirm_close(hwnd: isize) -> bool {
    if WRITES.load(Ordering::SeqCst) > 0 || desktop::busy() {
        unsafe {
            MessageBoxW(
                hwnd,
                wide("请先取消任务，或等待任务完成后再关闭。").as_ptr(),
                wide(TITLE).as_ptr(),
                MB_ICONINFORMATION,
            );
        }
        return false;
    }
    !DIRTY.load(Ordering::SeqCst)
        || unsafe {
            MessageBoxW(
                hwnd,
                wide("Hosts 修改尚未保存，确定要放弃修改并关闭吗？").as_ptr(),
                wide(TITLE).as_ptr(),
                MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
            ) == IDYES
        }
}

fn launch() -> Result<()> {
    let Some(lock) = instance()? else {
        return Ok(());
    };
    let events = EventLoopBuilder::<Value>::with_user_event().build();
    let _ = PROXY.set(events.create_proxy());
    let window = WindowBuilder::new()
        .with_title(TITLE)
        .with_inner_size(LogicalSize::new(1280., 860.))
        .with_min_inner_size(LogicalSize::new(860., 620.))
        .with_window_icon(icon())
        .build(&events)?;
    let hwnd = window.hwnd() as isize;
    let mut context = WebContext::new(Some(data_dir().join("WebView2")));
    let view = WebViewBuilder::new(&window)
        .with_web_context(&mut context)
        .with_custom_protocol("opai".into(), |request| {
            let (status, mime, bytes) = match asset(request.uri().path()) {
                Some((mime, bytes)) => (200, mime, bytes),
                None => (404, "text/plain", &b"Not found"[..]),
            };
            Response::builder()
                .status(status)
                .header("Content-Type", mime)
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(Cow::Borrowed(bytes))
                .unwrap()
        })
        .with_navigation_handler(|url| {
            matches!(url.as_str(), "opai://localhost/" | "http://opai.localhost/")
                && !DIRTY.load(Ordering::SeqCst)
                && WRITES.load(Ordering::SeqCst) == 0
        })
        .with_new_window_req_handler(|_| false)
        .with_ipc_handler(move |request| receive(hwnd, request))
        .with_url("opai://localhost/")
        .build()
        .context("无法加载界面，请检查 WebView2 运行时。Windows 7、8、8.1 请使用 109 版。")?;
    events.run(move |event, _, flow| {
        let _keep_alive = (&lock, &window, &context);
        *flow = ControlFlow::Wait;
        match event {
            Event::LoopDestroyed => cleanup::shutdown(),
            Event::UserEvent(Value::Null) => *flow = ControlFlow::Exit,
            Event::UserEvent(message) => {
                let _ = view.evaluate_script(&format!("window.receiveOpaiMessage?.({message})"));
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } if confirm_close(hwnd) => *flow = ControlFlow::Exit,
            _ => {}
        }
    })
}

fn main() {
    if let Err(error) = launch() {
        unsafe {
            MessageBoxW(
                0,
                wide(format!("{error:#}")).as_ptr(),
                wide(TITLE).as_ptr(),
                MB_ICONERROR,
            );
        }
    }
}

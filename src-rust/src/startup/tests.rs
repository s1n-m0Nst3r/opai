use super::{
    model::{approval_status, RegistryValue},
    *,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{cell::RefCell, fs};
use tempfile::tempdir;

#[derive(Default)]
struct Fake {
    scan: RefCell<Scan>,
    removed_run: RefCell<Option<Entry>>,
}

impl Platform for Fake {
    fn scan(&self) -> Result<Scan> {
        let mut scan = self.scan.borrow().clone();
        scan.entries.retain(|entry| {
            entry
                .file
                .as_ref()
                .map_or(true, |file| std::path::Path::new(&file.path).is_file())
        });
        Ok(scan)
    }

    fn modify(&self, request: Value, view32: bool) -> Result<()> {
        let mut scan = self.scan.borrow_mut();
        match request["action"].as_str().unwrap() {
            "setApproval" | "deleteApproval" => {
                let entry = scan
                    .entries
                    .iter_mut()
                    .find(|e| json!(e.approval.as_ref().unwrap().reference) == request["ref"])
                    .unwrap();
                let approval = entry.approval.as_mut().unwrap();
                assert_eq!(json!(approval.value), request["expected"]);
                assert_eq!(
                    json!(entry.run.as_ref().unwrap().value),
                    request["expectedRun"]
                );
                assert_eq!(
                    request["action"] == "deleteApproval",
                    request["value"].is_null()
                );
                approval.value = serde_json::from_value(request["value"].clone())?;
            }
            "deleteRun" => {
                assert!(!scan.modern && view32);
                let entry = scan.entries.remove(0);
                assert_eq!(
                    request["expected"],
                    json!(entry.run.as_ref().unwrap().value)
                );
                *self.removed_run.borrow_mut() = Some(entry);
            }
            "restoreRun" => {
                assert!(view32 && scan.entries.is_empty());
                let entry = self.removed_run.borrow_mut().take().unwrap();
                assert_eq!(request["value"], json!(entry.run.as_ref().unwrap().value));
                assert_eq!(request["expected"], Value::Null);
                scan.entries.push(entry);
            }
            "setTaskEnabled" => {
                let item = &mut scan.entries[0];
                let task = item.task.as_mut().unwrap();
                assert_eq!(request["ref"], json!(task));
                task.enabled = request["enabled"].as_bool().unwrap();
                item.status = if task.enabled {
                    Status::Enabled
                } else {
                    Status::Disabled
                };
            }
            _ => panic!("unexpected modification"),
        }
        Ok(())
    }
}

fn manager(directory: &std::path::Path, modern: bool, entries: Vec<Entry>) -> Manager<Fake> {
    let platform = Fake::default();
    platform.scan.borrow_mut().modern = modern;
    platform.scan.borrow_mut().entries = entries;
    Manager::new(platform, directory.join("backups"))
}

fn run(view: &str) -> Entry {
    let command = r#""%ProgramFiles%\Demo 应用\Demo.exe" --login"#;
    serde_json::from_value(json!({
        "name":"Demo", "source":"run", "status":"enabled", "scope":"machine",
        "location":"HKLM\\Run", "targetPath":null, "command":command,
        "run":{"name":"Demo","view":view,"scope":"machine","value":{"kind":"ExpandString","value":command}},
        "approval":{"ref":{"name":"Demo","view":view,"scope":"machine","source":"run"},"readable":true,"value":null}
    })).unwrap()
}

fn task(path: &str, reason: Option<&str>) -> Entry {
    serde_json::from_value(json!({
        "name":"Demo","source":"task","scope":"user","command":"Demo.exe","status":"enabled",
        "location":path,"trigger":"登录","task":{"path":path,"reason":reason,"enabled":true,"fingerprint":digest(b"xml")}
    })).unwrap()
}

fn binary(flag: u8) -> RegistryValue {
    let mut bytes = [0; 12];
    bytes[0] = flag;
    bytes[7] = 123;
    RegistryValue {
        kind: "Binary".into(),
        value: STANDARD.encode(bytes),
    }
}

#[test]
fn legacy_id_and_approval_layout() {
    assert_eq!(
        run("64").id(),
        "fc25229947849851f062d8d9a03da4525be449df326fb4b2efefbbd25e2bb355"
    );
    assert_ne!(run("64").id(), run("32").id());
    for flag in [2, 6] {
        let initial = binary(flag);
        assert_eq!(approval_status(Some(&initial)), Status::Enabled);
        let disabled = approval_value(Some(&initial), false);
        assert_eq!(approval_status(Some(&disabled)), Status::Disabled);
        let bytes = STANDARD.decode(disabled.value).unwrap();
        assert_eq!(bytes[0], flag + 1);
        assert!(bytes[4..].iter().any(|byte| *byte != 0));
    }
    assert_eq!(approval_status(Some(&binary(42))), Status::Unknown);
    let mut bad = binary(2);
    bad.value = STANDARD.encode([2u8; 12]);
    assert_eq!(approval_status(Some(&bad)), Status::Unknown);
}

#[test]
fn approval_restart_restores_absence_and_original_bytes_only_in_selected_view() -> Result<()> {
    for original in [None, Some(binary(6))] {
        let temp = tempdir()?;
        let mut entry = run("64");
        entry.approval.as_mut().unwrap().value = original.clone();
        let id = entry.id();
        let mut app = manager(temp.path(), true, vec![entry, run("32")]);
        app.snapshot()?;
        let result = app.set_enabled(&id, false)?;
        assert_eq!(result["entries"][0]["status"], "disabled");
        assert_eq!(result["entries"][1]["status"], "enabled");
        let mut reopened = Manager::new(app.platform, app.directory);
        reopened.snapshot()?;
        reopened.set_enabled(&id, true)?;
        assert_eq!(
            reopened.platform.scan.borrow().entries[0]
                .approval
                .as_ref()
                .unwrap()
                .value,
            original
        );
        assert_eq!(fs::read_dir(reopened.directory)?.count(), 0);
    }
    Ok(())
}

#[test]
fn refuse_stale_entries_broken_backups_and_conflicting_flags() -> Result<()> {
    let temp = tempdir()?;
    let entry = run("64");
    let id = entry.id();
    let mut app = manager(temp.path(), true, vec![entry]);
    app.snapshot()?;
    app.platform.scan.borrow_mut().entries[0].target_path = Some("other.exe".to_owned());
    assert!(app.set_enabled(&id, false).is_err());
    app.snapshot()?;
    app.set_enabled(&id, false)?;
    app.platform.scan.borrow_mut().entries[0]
        .approval
        .as_mut()
        .unwrap()
        .value = Some(binary(7));
    assert_eq!(app.snapshot()?["entries"][0]["canToggle"], false);
    assert!(app.set_enabled(&id, true).is_err());
    fs::write(app.directory.join(format!("{id}.json")), b"invalid")?;
    let result = app.snapshot()?;
    assert_eq!(result["entries"][0]["canToggle"], false);
    assert_eq!(result["warnings"].as_array().unwrap().len(), 1);
    assert!(app.set_enabled(&id, true).is_err());
    Ok(())
}

#[test]
fn win7_run_uses_raw_registry_data_and_requires_a_complete_scan() -> Result<()> {
    let temp = tempdir()?;
    let entry = run("32");
    let id = entry.id();
    let mut app = manager(temp.path(), false, vec![entry.clone()]);
    app.snapshot()?;
    assert_eq!(
        app.set_enabled(&id, false)?["entries"][0]["status"],
        "disabled"
    );
    app.platform
        .scan
        .borrow_mut()
        .incomplete
        .push(entry.source_key());
    assert_eq!(app.snapshot()?["entries"][0]["canToggle"], false);
    assert!(app.set_enabled(&id, true).is_err());
    app.platform.scan.borrow_mut().incomplete.clear();
    let mut replacement = entry;
    replacement.command = "replacement".to_owned();
    app.platform.scan.borrow_mut().entries.push(replacement);
    assert!(app.set_enabled(&id, true).is_err());
    app.platform.scan.borrow_mut().entries.clear();
    app.snapshot()?;
    assert_eq!(
        app.set_enabled(&id, true)?["entries"][0]["status"],
        "enabled"
    );
    Ok(())
}

#[test]
fn win7_file_restore_checks_hash_and_never_overwrites_existing_files() -> Result<()> {
    let temp = tempdir()?;
    let folder = temp.path().join("启动 Startup");
    fs::create_dir(&folder)?;
    let file = folder.join("Demo.lnk");
    fs::write(&file, [0, 10, 255])?;
    let item: Entry = serde_json::from_value(json!({
        "name":"Demo.lnk", "source":"folder","scope":"user","command":"demo","location":file,
        "file":{"directory":folder,"path":file},"status":"enabled"
    }))?;
    let id = item.id();
    let mut app = manager(temp.path(), false, vec![item]);
    app.platform
        .scan
        .borrow_mut()
        .folders
        .insert("user".into(), Some(folder.to_string_lossy().into()));
    app.snapshot()?;
    assert_eq!(
        app.set_enabled(&id, false)?["entries"][0]["status"],
        "disabled"
    );
    assert!(!file.exists());
    fs::write(&file, b"new")?;
    assert!(app.set_enabled(&id, true).is_err());
    assert!(app.set_enabled(&id, false).is_err());
    assert_eq!(fs::read(&file)?, b"new");
    fs::remove_file(&file)?;
    let data = fs::read_dir(&app.directory)?
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.extension().unwrap() == "startup-file")
        .unwrap();
    fs::write(&data, b"broken")?;
    assert!(app.set_enabled(&id, true).is_err());
    assert!(!file.exists());
    fs::write(&data, [0, 10, 255])?;
    app.set_enabled(&id, true)?;
    assert_eq!(fs::read(&file)?, [0, 10, 255]);
    assert_eq!(fs::read_dir(app.directory)?.count(), 0);
    Ok(())
}

#[test]
fn run_once_and_system_or_unverified_tasks_are_always_read_only() -> Result<()> {
    let temp = tempdir()?;
    let mut once = run("64");
    once.source = Source::RunOnce;
    for item in [
        once,
        task(r"\Microsoft\Test", None),
        task(r"\windows\Test", None),
        task(r"\Vendor\..\Test", None),
        task(r"\Vendor\Test", Some("unverified")),
    ] {
        let id = item.id();
        let mut app = manager(temp.path(), true, vec![item]);
        assert_eq!(app.snapshot()?["entries"][0]["canToggle"], false);
        assert!(app.set_enabled(&id, false).is_err());
        assert!(!app.directory.exists());
    }
    Ok(())
}

#[test]
fn restore_only_unchanged_third_party_task_and_never_recreate_missing_task() -> Result<()> {
    let temp = tempdir()?;
    let item = task(r"\Vendor\Test", None);
    let id = item.id();
    let mut app = manager(temp.path(), true, vec![item]);
    app.snapshot()?;
    app.set_enabled(&id, false)?;
    let mut app = Manager::new(app.platform, app.directory);
    app.snapshot()?;
    app.set_enabled(&id, true)?;
    app.set_enabled(&id, false)?;
    app.platform.scan.borrow_mut().entries[0]
        .task
        .as_mut()
        .unwrap()
        .fingerprint = digest(b"new");
    assert_eq!(app.snapshot()?["entries"][0]["canToggle"], false);
    assert!(app.set_enabled(&id, true).is_err());
    app.platform.scan.borrow_mut().entries.clear();
    assert!(app.set_enabled(&id, true).is_err());
    assert_eq!(app.snapshot()?["entries"], json!([]));
    Ok(())
}

#[test]
fn only_local_executable_icons_are_cached_and_corrupt_png_is_regenerated() -> Result<()> {
    let temp = tempdir()?;
    let mut cache = icons::Cache::new(temp.path().to_owned());
    for invalid in [
        r"\\remote\dir\app.exe",
        r"C:\..\demo.exe",
        r"C:\file.exe:stream.exe",
        r"C:\NUL.exe",
        "one.exe",
    ] {
        assert!(!icons::local_path(invalid));
        assert!(cache.get(None, Some(invalid)).is_none());
    }
    let executable = format!(r"{}\System32\cmd.exe", std::env::var("SystemRoot")?);
    let icon = cache
        .get(Some(&executable), None)
        .context("No embedded icon")?;
    let data = STANDARD.decode(icon.strip_prefix("data:image/png;base64,").unwrap())?;
    let mut reader = png::Decoder::new(&data[..]).read_info()?;
    let mut pixels = [0; 32 * 32 * 4];
    reader.next_frame(&mut pixels)?;
    assert!(pixels.chunks_exact(4).any(|pixel| pixel[3] > 0));
    assert!(pixels.chunks_exact(4).any(|pixel| pixel[3] == 0));
    let first = fs::read_dir(temp.path())?.next().unwrap()?.path();
    let mut reopened = icons::Cache::new(temp.path().to_owned());
    assert_eq!(reopened.get(Some(&executable), None).as_ref(), Some(&icon));
    fs::write(&first, b"bad png")?;
    let mut reopened = icons::Cache::new(temp.path().to_owned());
    assert_eq!(reopened.get(Some(&executable), None).as_ref(), Some(&icon));
    assert_eq!(fs::read(first)?, data);
    Ok(())
}

#[test]
#[ignore = "read-only smoke test against local Windows startup configuration"]
fn scan_local_settings_and_resolve_owned_service_icons() -> Result<()> {
    let temp = tempdir()?;
    let mut cache = icons::Cache::new(temp.path().to_owned());
    let mut app = Manager::new(Windows, temp.path().join("backups"));
    let result = app.snapshot()?;
    let tasks = app
        .visible
        .values()
        .filter(|entry| entry.source == Source::Task)
        .count();
    println!(
        "startup={}, tasks={tasks}, warnings={}",
        app.visible.len() - tasks,
        result["warnings"]
    );
    for entry in app
        .visible
        .values()
        .filter(|entry| entry.source != Source::Task)
    {
        let image = cache.get(entry.target(), None);
        println!("startup={}, embedded={}", entry.name, image.is_some());
    }
    let result = scan_services()?;
    assert!(result.get("applicationIcons").is_none());
    let rows = result["entries"].as_array().unwrap();
    assert!(!rows.is_empty());
    println!("services={}, warnings={}", rows.len(), result["warnings"]);
    for row in rows {
        let id = row["id"].as_str().unwrap();
        let service = lookup(id)?.unwrap();
        if service.application.is_some() {
            let image = cache.get(service.application.as_deref(), None);
            println!("service={}, owned icon={}", row["name"], image.is_some());
        }
    }
    Ok(())
}

use super::*;
pub(super) static STATE: once_cell::sync::OnceCell<PathBuf> = once_cell::sync::OnceCell::new();

#[test]
fn windows_paths_reject_unsafe_components() {
    for name in [
        "",
        "..",
        ".",
        "NUL",
        "com1.png",
        "aux.lock",
        "$data:stream",
        "name.",
        "bad ",
        "a/b",
        r"C:\foo",
    ] {
        assert!(segment(name).is_err(), "{name}");
    }
    for name in [
        r"\\.\pipe\test",
        r"\\?\C:\temp",
        r"C:relative",
        r"C:\..\outside",
    ] {
        assert!(absolute(name).is_err(), "{name}");
    }
    assert_eq!(index::display_ext("archive.TAR.GZ"), ".tar.gz");
    assert_eq!(index::display_ext(".unknown"), "");
}

#[test]
fn zip_roundtrip_interoperability_and_limits() -> Result<()> {
    let cancel = AtomicBool::new(false);
    let dir = tempfile::tempdir()?;
    let zip = dir.path().join("归档.zip");
    let payload = (0..CHUNK * 3).map(|i| (i % 253) as u8).collect::<Vec<_>>();
    let name = "目录/中 文.xml";
    {
        let mut file = File::create(&zip)?;
        let mut writer = archive::Writer::new(&mut file, None, &cancel)?;
        writer.add(
            name,
            &mut payload.as_slice(),
            payload.len() as u64,
            0,
            &cancel,
        )?;
        writer.finish(&cancel)?;
    }
    let appended = dir.path().join("append.zip");
    {
        let mut old = archive::Reader::open(&zip)?;
        let mut file = File::create(&appended)?;
        let mut writer = archive::Writer::new(&mut file, Some(&mut old), &cancel)?;
        writer.add("empty.txt", &mut &b""[..], 0, 0, &cancel)?;
        writer.finish(&cancel)?;
    }
    let mut independent = zip::ZipArchive::new(File::open(&appended)?)?;
    assert_eq!(independent.len(), 2);
    let mut extracted = Vec::new();
    independent.by_name(name)?.read_to_end(&mut extracted)?;
    assert_eq!(extracted, payload);
    let db = database(dir.path())?;
    let mut reader = archive::Reader::open(&appended)?;
    reader.catalog(&db, &cancel)?;
    assert!(reader
        .extract(&db, name, &mut io::sink(), 1, &cancel)
        .is_err());
    let mut actual = Vec::new();
    reader.extract(&db, name, &mut actual, MAX_ENTRY, &cancel)?;
    assert_eq!(actual, payload);
    db.execute("UPDATE central SET crc=crc+1 WHERE name=?", [name])?;
    assert!(reader
        .extract(&db, name, &mut io::sink(), MAX_ENTRY, &cancel)
        .is_err());
    cancel.store(true, Ordering::Relaxed);
    assert!(reader
        .extract(&db, "empty.txt", &mut io::sink(), MAX_ENTRY, &cancel)
        .is_err());
    Ok(())
}

#[test]
fn zip64_directory_is_parsed_without_loading_bodies() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("zip64.zip");
    let mut file = zip::ZipWriter::new(File::create(&path)?);
    file.start_file(
        "file.txt",
        zip::write::FileOptions::default().large_file(true),
    )?;
    file.write_all(b"zip64")?;
    file.finish()?;
    drop(file);
    // Promote a small interoperable ZIP to an archive with a ZIP64 EOCD. This
    // exercises offsets and counts without creating a multi-gigabyte fixture.
    let mut raw = fs::read(&path)?;
    let eocd = raw.split_off(raw.len() - 22);
    let offset = u32::from_le_bytes(eocd[16..20].try_into()?);
    let size = u32::from_le_bytes(eocd[12..16].try_into()?);
    let end = raw.len() as u64;
    raw.extend(0x06064b50u32.to_le_bytes());
    raw.extend(44u64.to_le_bytes());
    raw.extend([45, 0, 45, 0]);
    raw.extend([0; 8]);
    for value in [1, 1, size as u64, offset as u64] {
        raw.extend(value.to_le_bytes());
    }
    raw.extend(0x07064b50u32.to_le_bytes());
    raw.extend([0; 4]);
    raw.extend(end.to_le_bytes());
    raw.extend(1u32.to_le_bytes());
    raw.extend(&eocd[..8]);
    raw.extend([255; 12]);
    raw.extend([0; 2]);
    fs::write(&path, &raw)?;
    let mut archive = archive::Reader::open(&path)?;
    let db = database(temp.path())?;
    let cancel = AtomicBool::new(false);
    archive.catalog(&db, &cancel)?;
    let mut content = Vec::new();
    archive.extract(&db, "file.txt", &mut content, 5, &cancel)?;
    assert_eq!(content, b"zip64");
    Ok(())
}

fn wait_for(id: &Value, method: &str) -> Result<Value> {
    let start = Instant::now();
    loop {
        let state = handle(method, std::slice::from_ref(id))?;
        match text(&state["phase"]) {
            "ready" | "completed" => return Ok(state),
            "failed" | "resource" | "cancelled" => bail!("测试任务失败：{state}"),
            _ => {}
        }
        ensure!(start.elapsed() < Duration::from_secs(120), "等待任务超时。");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn task(request: Value) -> Result<Value> {
    let job = handle("start", &[request])?;
    let result = wait_for(&job["taskId"], "task-state")?;
    Ok(result["result"].clone())
}

#[cfg(windows)]
#[test]
fn isolated_scan_freeze_backup_restore_and_delete() -> Result<()> {
    let temp = tempfile::tempdir()?;
    STATE.set(temp.path().join("state")).unwrap();
    let input = temp.path().join("源 目录");
    let output = temp.path().join("归档");
    let extract = temp.path().join("解压");
    let mut deep = input.clone();
    for i in 0..7 {
        deep.push(format!("段{i}-{}", "x".repeat(32)));
    }
    fs::create_dir_all(&deep)?;
    let file = deep.join("A 测试 [1] & 100%.xml");
    assert!(file.as_os_str().len() > 260);
    fs::write(&file, b"temporary test data")?;
    fs::write(input.join("keep.mp3"), b"ignored")?;
    let scan = handle(
        "scan",
        &[json!({"roots":[input,input],"selection":{"extensions":["xml"]}})],
    )?["scanId"]
        .clone();
    let state = wait_for(&scan, "scan-state")?;
    assert_eq!(state["files"], 1);
    let page = handle(
        "scan-page",
        &[scan.clone(), json!({"search":"测试","pageSize":1})],
    )?;
    assert_eq!(page["total"], 1);
    let selected = handle(
        "select",
        &[scan.clone(), json!({"kind":"page","selected":true})],
    )?;
    assert_eq!(selected["files"], 1);
    let frozen = handle(
        "freeze",
        &[
            scan.clone(),
            json!({"kind":"backup","destinationDirectory":output,"fileName":"test.zip"}),
        ],
    )?;
    handle("select", &[scan.clone(), json!({"kind":"clear"})])?;
    let backup = task(json!({"kind":"backup","freezeId":frozen["freezeId"]}))?;
    assert_eq!(backup["ok"], 1);
    assert!(handle(
        "start",
        &[json!({"kind":"delete","freezeId":frozen["freezeId"]})]
    )
    .is_err());
    let zip = backup["zipPath"].clone();
    let listing = handle("zip", std::slice::from_ref(&zip))?;
    assert_eq!(listing["batches"][0]["verdict"], "match", "{listing}");
    let custom = json!({"zipPath":zip,"mode":"custom","targetDirectory":extract,"conflict":"skip","entries":{"all":true}});
    let check = handle("check-restore", std::slice::from_ref(&custom))?;
    assert_eq!(check["blocked"], 0, "{check}");
    let result = task(json!({"kind":"restore","restore":custom}))?;
    assert_eq!(result["ok"], 1, "{result}");
    let custom_file = extract.join(file.to_string_lossy().replace(':', ""));
    assert_eq!(fs::read(custom_file)?, b"temporary test data");
    handle("select", &[scan.clone(), json!({"kind":"invert"})])?;
    let next = handle(
        "freeze",
        &[
            scan.clone(),
            json!({"kind":"backup-delete","destinationDirectory":output,"fileName":"test.zip","append":true,"conflict":"rename"}),
        ],
    )?;
    let result = task(json!({"kind":"backup-delete","freezeId":next["freezeId"]}))?;
    assert_eq!(result["ok"], 1, "{result}");
    assert!(!file.try_exists()?);
    assert!(input.join("keep.mp3").is_file());
    let listing = handle("zip", std::slice::from_ref(&zip))?;
    assert_eq!(listing["totalFiles"], 2);
    let page = handle("restore-page", &[zip.clone(), json!({})])?;
    assert_eq!(page["rows"][1]["version"], 2);
    let restore = json!({"zipPath":zip,"mode":"original","conflict":"skip","entries":[page["rows"][1]["id"]]});
    let check = handle("check-restore", std::slice::from_ref(&restore))?;
    if page["rows"][1]["volume"].is_null() {
        assert_eq!(check["originalAllowed"], false);
    } else {
        assert_eq!(check["originalAllowed"], true, "{check}");
        let restored = task(json!({"kind":"restore","restore":restore}))?;
        assert_eq!(restored["ok"], 1, "{restored}");
        assert_eq!(fs::read(&file)?, b"temporary test data");
    }
    // The user confirmed a frozen selection. A replacement file must survive.
    let stale = handle("freeze", &[scan, json!({"kind":"delete"})])?;
    fs::write(&file, b"different size")?;
    let result = task(json!({"kind":"delete","freezeId":stale["freezeId"]}))?;
    assert_eq!(result["failed"], 1);
    assert_eq!(fs::read(&file)?, b"different size");
    let errors = handle("task-results", &[result["taskId"].clone(), json!({})])?;
    assert_eq!(errors["rows"][0]["status"], "failed");
    let csv = handle("export", &[result["taskId"].clone()])?;
    assert!(fs::read_to_string(text(&csv))?.contains("A 测试"));

    let plain = temp.path().join("plain.zip");
    {
        let mut archive = zip::ZipWriter::new(File::create(&plain)?);
        for name in [
            "valid.txt",
            "../outside.txt",
            "bad:ads",
            "NUL.txt",
            r"\\host\share\target",
            r"C:\absolute.txt",
        ] {
            archive.start_file(name, zip::write::FileOptions::default())?;
            archive.write_all(b"plain")?;
        }
        archive.finish()?;
    }
    let mut request =
        json!({"zipPath":plain,"mode":"original","entries":{"all":true},"conflict":"overwrite"});
    let check = handle("check-restore", std::slice::from_ref(&request))?;
    assert_eq!(check["blocked"], 6);
    request["mode"] = json!("custom");
    request["targetDirectory"] = json!(extract);
    let check = handle("check-restore", std::slice::from_ref(&request))?;
    assert_eq!(check["blocked"], 5);
    let result = task(json!({"kind":"restore","restore":request}))?;
    assert_eq!(result["ok"], 1);
    assert_eq!(result["failed"], 5);
    assert_eq!(fs::read(extract.join("valid.txt"))?, b"plain");
    assert!(!temp.path().join("outside.txt").exists());
    shutdown();
    assert_eq!(fs::read_dir(state_dir().join("indexes"))?.count(), 0);
    Ok(())
}

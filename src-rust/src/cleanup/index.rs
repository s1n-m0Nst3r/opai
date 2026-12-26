use super::*;
use walkdir::WalkDir;

const GROUPS:&[(&str,&str)]=&[
("audio", ".mp3 .wav .flac .aac .m4a .wma .ogg .opus .ape .aiff .aif .amr .mid .midi"),
("archive", ".zip .rar .7z .tar .gz .bz2 .xz .zst .tgz .tbz2 .txz .cab .tar.gz .tar.bz2 .tar.xz .tar.zst"),
("document", ".txt .md .pdf .doc .docx .xls .xlsx .ppt .pptx .rtf .odt .ods .odp .wps .et .dps .epub .mobi"),
("executable", ".exe .com .msi .msp .msix .msixbundle .appx .appxbundle"),
("image", ".jpg .jpeg .png .gif .bmp .webp .tif .tiff .svg .ico .heic .heif .avif .psd"),
("video", ".mp4 .mkv .avi .mov .wmv .flv .webm .m4v .mpeg .mpg .ts .mts .m2ts .3gp .vob .ogv .rm .rmvb"),
("data", ".xml .json .jsonl .ndjson .csv .tsv .yaml .yml .toml .ini .cfg .conf .config .properties .xsd .dtd .xsl .xslt .html .htm .xhtml"),
];

static CURRENT: Lazy<Mutex<Option<Arc<Scan>>>> = Lazy::new(|| Mutex::new(None));
pub(super) fn clear() {
    if let Ok(mut current) = CURRENT.try_lock() {
        current.take();
    }
}
struct Scan {
    id: String,
    dir: TempDir,
    cancel: AtomicBool,
    state: Mutex<Value>,
    summary: Mutex<Value>,
    frozen: Mutex<Option<Frozen>>,
}
pub(super) struct Frozen {
    pub dir: TempDir,
    pub summary: Value,
}

pub(super) fn scanning() -> bool {
    lock(&CURRENT)
        .as_ref()
        .is_some_and(|scan| lock(&scan.state)["phase"] == "scanning")
}

pub(super) fn create(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE files(id TEXT PRIMARY KEY, name TEXT, extension TEXT, size INTEGER,
        mtime INTEGER, path TEXT, volume TEXT, selected INTEGER NOT NULL DEFAULT 0, batch TEXT,
        entry TEXT, archive TEXT UNIQUE, version INTEGER DEFAULT 0, previous TEXT, sha TEXT,
        ordinal INTEGER, crc INTEGER);
        CREATE INDEX paths ON files(path COLLATE NOCASE);
        CREATE TABLE revision(n INTEGER); INSERT INTO revision VALUES(0);",
    )?;
    Ok(())
}

fn types(selection: &Value) -> HashSet<String> {
    let mut set: HashSet<_> = strings(&selection["extensions"])
        .filter_map(extension)
        .collect();
    for (id, extensions) in GROUPS {
        if selection["allTypes"] == true || strings(&selection["groups"]).any(|group| group == *id)
        {
            set.extend(extensions.split_ascii_whitespace().map(str::to_owned));
        }
    }
    set
}

fn suffix(name: &str, known: &HashSet<String>, all: bool) -> Option<String> {
    let lower = name.to_lowercase();
    let mut last = "";
    for (i, _) in lower.match_indices('.').filter(|(i, _)| *i > 0) {
        last = &lower[i..];
        if known.contains(last) {
            return Some(last.into());
        }
    }
    if !all {
        return None;
    }
    if !last.chars().nth(1).is_some_and(char::is_alphanumeric)
        || !last
            .chars()
            .all(|c| c.is_alphanumeric() || ".+-".contains(c))
    {
        last = "";
    }
    Some(last.into())
}

pub(super) fn display_ext(name: &str) -> String {
    static SET: Lazy<HashSet<String>> = Lazy::new(|| types(&json!({"allTypes":true})));
    suffix(name, &SET, true).unwrap_or_default()
}

pub(super) fn volume<'a>(drives: &'a Value, path: &str) -> Option<&'a str> {
    let root = path.get(..3)?;
    drives
        .as_array()?
        .iter()
        .find(|d| text(&d["root"]).eq_ignore_ascii_case(root))?["volume"]
        .as_str()
}

fn normalized(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().to_lowercase())
}

pub(super) fn start(request: Value) -> Result<Value> {
    let mut current = lock(&CURRENT);
    ensure!(
        !task::busy()
            && !current
                .as_ref()
                .is_some_and(|s| lock(&s.state)["phase"] == "scanning"),
        "请等待当前任务结束。"
    );
    let id = uuid();
    let scan = Arc::new(Scan {
        id: id.clone(),
        dir: temp_index()?,
        cancel: AtomicBool::new(false),
        state: Mutex::new(
            json!({"scanId":id,"phase":"scanning","files":0,"bytes":0,"current":"","errors":0,"error":null}),
        ),
        summary: Mutex::new(Value::Null),
        frozen: Mutex::new(None),
    });
    let worker = scan.clone();
    std::thread::Builder::new()
        .name("cleanup-scan".into())
        .spawn(move || {
            let scan = worker;
            let result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| walk(&scan, &request)))
                    .unwrap_or_else(|_| Err(anyhow!("扫描意外中断。")));
            let state = {
                let mut state = lock(&scan.state);
                match result {
                    Ok(summary) => {
                        *lock(&scan.summary) = summary.clone();
                        for key in ["files", "bytes", "errors"] {
                            state[key] = summary[key].clone();
                        }
                        state["phase"] = json!("ready");
                    }
                    Err(e) => {
                        state["phase"] = json!(if scan.cancel.load(Ordering::Relaxed) {
                            "cancelled"
                        } else {
                            "failed"
                        });
                        state["error"] = json!(e.to_string());
                    }
                }
                state["current"] = json!("");
                state.clone()
            };
            crate::emit("cleanup:scan", state);
        })?;
    *current = Some(scan);
    Ok(json!({"scanId":id}))
}

fn walk(scan: &Scan, request: &Value) -> Result<Value> {
    let begin = Instant::now();
    let mut last = begin;
    let selected = types(&request["selection"]);
    let all = request["selection"]["allTypes"] == true;
    ensure!(all || !selected.is_empty(), "请选择文件类型。");
    let whole = request["wholeComputer"] == true;
    let mut warnings = Vec::new();
    let drives = match drives() {
        Ok(drives) => drives,
        Err(e) if !whole => {
            warnings.push(format!("无法读取卷标识，备份只能还原到指定目录。{e}"));
            json!([])
        }
        Err(e) => return Err(e),
    };
    check_cancel(&scan.cancel)?;
    let system = if whole {
        crate::powershell(VOLUMES, &json!({"action":"excluded"}))?
    } else {
        Value::Null
    };
    let mut excluded: Vec<_> = strings(&system["directories"])
        .chain(strings(&request["excludeDirectories"]))
        .map(absolute)
        .collect::<Result<_>>()?;
    excluded.push(state_dir());
    excluded.push(std::env::current_exe()?);
    let excluded_keys: Vec<_> = excluded.iter().map(|p| normalized(p)).collect();
    let mut candidates: Vec<_> = strings(&request["roots"])
        .map(absolute)
        .collect::<Result<_>>()?;
    if whole {
        for drive in drives.as_array().unwrap() {
            candidates.push(absolute(text(&drive["root"]))?);
        }
    }
    candidates.sort_by_key(|p| p.components().count());
    let mut keys = Vec::new();
    let mut roots = Vec::new();
    for candidate in candidates {
        let key = normalized(&candidate);
        if keys.iter().any(|k: &PathBuf| key.starts_with(k))
            || excluded_keys.iter().any(|k| key.starts_with(k))
        {
            continue;
        }
        if let Err(e) = check_path(&candidate) {
            warnings.push(format!("已跳过 {}。{e}", candidate.display()));
            continue;
        }
        if !candidate.is_dir() {
            warnings.push(format!("目录不存在，已跳过 {}", candidate.display()));
            continue;
        }
        keys.push(key);
        roots.push(candidate);
    }
    ensure!(
        !roots.is_empty(),
        "{}",
        warnings
            .last()
            .map(String::as_str)
            .unwrap_or("没有可扫描的目录。")
    );
    let mut db = database(scan.dir.path())?;
    create(&db)?;
    let tx = db.transaction()?;
    let mut insert = tx.prepare(
        "INSERT INTO files(id,name,extension,size,mtime,path,volume) VALUES(?,?,?,?,?,?,?)",
    )?;
    let (mut files, mut bytes, mut links, mut other, mut errors) = (0u64, 0u64, 0, 0, 0);
    for root in &roots {
        let mut walker = WalkDir::new(root)
            .follow_links(false)
            .follow_root_links(false)
            .max_open(8)
            .into_iter();
        while let Some(item) = walker.next() {
            check_cancel(&scan.cancel)?;
            let Ok(entry) = item else {
                errors += 1;
                continue;
            };
            let path = entry.path();
            let Some(full) = path.to_str() else {
                other += 1;
                continue;
            };
            if last.elapsed() >= Duration::from_millis(250) {
                let state = json!({"scanId":scan.id,"phase":"scanning","files":files,"bytes":bytes,"current":full,"errors":errors,"error":null});
                *lock(&scan.state) = state.clone();
                crate::emit("cleanup:scan", state);
                last = Instant::now();
            }
            let key = normalized(path);
            let name = entry.file_name().to_string_lossy();
            let skip = excluded_keys.iter().any(|k| key.starts_with(k))
                || name.starts_with(".opai-backup-")
                || name.starts_with(".opai-") && name.ends_with(".tmp");
            let Ok(meta) = entry.metadata() else {
                errors += 1;
                if entry.file_type().is_dir() {
                    walker.skip_current_dir();
                }
                continue;
            };
            if is_reparse(&meta) || skip {
                if is_reparse(&meta) {
                    links += 1
                } else {
                    other += 1
                }
                if entry.file_type().is_dir() {
                    walker.skip_current_dir();
                }
                continue;
            }
            if meta.is_dir() {
                continue;
            }
            if !all && suffix(&name, &selected, false).is_none() {
                other += 1;
                continue;
            }
            if !meta.is_file() || segment(&name).is_err() {
                other += 1;
                continue;
            }
            ensure!(files < MAX_FILES, "文件数量超过限制，请缩小扫描范围。");
            insert.execute(params![
                files.to_string(),
                name.as_ref(),
                display_ext(&name),
                meta.len(),
                modified(&meta)?,
                full,
                volume(&drives, full)
            ])?;
            files += 1;
            bytes = bytes.checked_add(meta.len()).context("文件总大小超限。")?;
        }
    }
    drop(insert);
    tx.commit()?;
    Ok(
        json!({"scanId":scan.id,"files":files,"bytes":bytes,"skippedLinks":links,"skippedOther":other,
        "errors":errors,"durationMs":begin.elapsed().as_millis(),"roots":roots,"excluded":excluded,"warnings":warnings}),
    )
}

pub(super) fn limits(query: &Value) -> (i64, i64, i64) {
    let page = query["page"]
        .as_i64()
        .unwrap_or(1)
        .clamp(1, i32::MAX as i64);
    let size = query["pageSize"].as_i64().unwrap_or(100).clamp(1, 500);
    (page, size, (page - 1) * size)
}

fn ordering(q: &Value) -> String {
    let column = match text(&q["sort"]) {
        "modified" => "mtime",
        "size" => "size",
        "path" => "path COLLATE NOCASE",
        _ => "name COLLATE NOCASE",
    };
    let direction = if q["direction"] == "desc" {
        "DESC"
    } else {
        "ASC"
    };
    format!("{column} {direction},rowid ASC")
}
pub(super) const FILTER: &str = "instr(lower(path),lower(?1))>0";

fn summary(db: &Connection) -> Result<Value> {
    Ok(db.query_row("SELECT count(*),coalesce(sum(size),0),coalesce(sum(selected),0),coalesce(sum(size*selected),0),(SELECT n FROM revision) FROM files",
        [],|r|Ok(json!({"totalFiles":r.get::<_,i64>(0)?,"totalBytes":r.get::<_,i64>(1)?,"files":r.get::<_,i64>(2)?,"bytes":r.get::<_,i64>(3)?,"revision":r.get::<_,i64>(4)?})))?)
}

pub(super) fn page(db: &Connection, q: &Value) -> Result<Value> {
    let (page, size, offset) = limits(q);
    let search = text(&q["search"]).trim();
    let stats = summary(db)?;
    let (total, matching): (i64, i64) = db.query_row(
        &format!("SELECT count(*),coalesce(sum(size),0) FROM files WHERE {FILTER}"),
        [search],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut statement=db.prepare(&format!("SELECT id,name,extension,size,mtime,path,volume,selected,batch,entry,archive,version,previous
         FROM files WHERE {FILTER} ORDER BY {} LIMIT ?2 OFFSET ?3",ordering(q)))?;
    let rows=statement.query_map(params![search,size,offset],|r|Ok(json!({
        "id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"extension":r.get::<_,String>(2)?,
        "size":r.get::<_,u64>(3)?,"modifiedAt":timestamp(r.get(4)?),"path":r.get::<_,String>(5)?,
        "volume":r.get::<_,Option<String>>(6)?,"selected":r.get::<_,bool>(7)?,
        "batchId":r.get::<_,Option<String>>(8)?,"entryId":r.get::<_,Option<String>>(9)?,
        "archivePath":r.get::<_,Option<String>>(10)?,"version":r.get::<_,i64>(11)?,"versionOf":r.get::<_,Option<String>>(12)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"rows":rows,"page":page,"pageSize":size,"total":total,"matchingBytes":matching,
        "totalBytes":stats["totalBytes"],"selected":stats["files"],"selectedBytes":stats["bytes"],"revision":stats["revision"]}),
    )
}

fn select(db: &Connection, action: &Value) -> Result<Value> {
    let q = &action["query"];
    let search = text(&q["search"]).trim();
    let selected = action["selected"] == true;
    match text(&action["kind"]) {
        "clear" => {
            db.execute("UPDATE files SET selected=0", [])?;
        }
        "ids" => {
            let mut statement = db.prepare("UPDATE files SET selected=? WHERE id=?")?;
            for id in strings(&action["ids"]) {
                statement.execute(params![selected, id])?;
            }
        }
        "invert" => {
            db.execute(
                &format!("UPDATE files SET selected=1-selected WHERE {FILTER}"),
                [search],
            )?;
        }
        "all" => {
            db.execute(
                &format!("UPDATE files SET selected=?2 WHERE {FILTER}"),
                params![search, selected],
            )?;
        }
        "page" => {
            let (_, size, offset) = limits(q);
            db.execute(&format!("UPDATE files SET selected=?2 WHERE rowid IN (SELECT rowid FROM files WHERE {FILTER} ORDER BY {} LIMIT ?3 OFFSET ?4)",ordering(q)),params![search,selected,size,offset])?;
        }
        _ => bail!("未知的选择操作。"),
    }
    db.execute("UPDATE revision SET n=n+1", [])?;
    summary(db)
}

fn freeze(scan: &Scan, db: &Connection, request: &Value) -> Result<Value> {
    let kind = text(&request["kind"]);
    ensure!(
        matches!(kind, "backup" | "backup-delete" | "delete"),
        "无效的操作。"
    );
    let mut zip = None;
    let mut destination = None;
    if kind != "delete" {
        let dir = absolute(text(&request["destinationDirectory"]))?;
        check_path(&dir)?;
        let mut name = text(&request["fileName"]).trim().to_owned();
        segment(&name)?;
        if !name.to_ascii_lowercase().ends_with(".zip") {
            name.push_str(".zip");
        }
        segment(&name)?;
        let path = dir.join(name);
        check_path(&path)?;
        ensure!(
            request["append"] == true || !path.try_exists()?,
            "同名压缩包已存在，请更换文件名或选择追加。"
        );
        ensure!(
            !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM files WHERE selected=1 AND path=? COLLATE NOCASE)",
                [path.to_string_lossy().as_ref()],
                |r| r.get::<_, bool>(0)
            )?,
            "目标压缩包在所选文件中。"
        );
        zip = Some(path);
        destination = Some(dir);
    }
    let dir = temp_index()?;
    db.execute(
        "ATTACH DATABASE ? AS snapshot",
        [dir.path().join("index.sqlite").to_string_lossy().as_ref()],
    )?;
    db.execute_batch("CREATE TABLE snapshot.files AS SELECT * FROM main.files WHERE selected=1;")?;
    let stats = summary(db)?;
    ensure!(stats["files"] != 0, "请选择文件。");
    let summary = json!({"freezeId":uuid(),"kind":kind,"files":stats["files"],"bytes":stats["bytes"],
        "zipPath":zip,"destinationDirectory":destination,"createdAt":now(),"scanId":scan.id,
        "append":request["append"]==true,"conflict":conflict_policy(&request["conflict"])});
    *lock(&scan.frozen) = Some(Frozen {
        dir,
        summary: summary.clone(),
    });
    Ok(summary)
}

pub(super) fn take(request: &Value) -> Result<Frozen> {
    let current = lock(&CURRENT);
    let scan = current.as_ref().context("扫描已失效。")?;
    let mut frozen = lock(&scan.frozen);
    let entry = frozen.as_ref().context("文件清单已失效，请重新确认。")?;
    ensure!(
        entry.summary["freezeId"] == request["freezeId"]
            && entry.summary["kind"] == request["kind"],
        "文件清单与任务不匹配。"
    );
    Ok(frozen.take().unwrap())
}

pub(super) fn handle(method: &str, id: &str, arg: &Value) -> Result<Value> {
    let scan = lock(&CURRENT)
        .as_ref()
        .filter(|s| s.id == id)
        .cloned()
        .context("扫描已失效。")?;
    match method {
        "scan-cancel" => {
            scan.cancel.store(true, Ordering::Relaxed);
            return Ok(Value::Null);
        }
        "scan-state" => return Ok(lock(&scan.state).clone()),
        _ => ensure!(lock(&scan.state)["phase"] == "ready", "扫描尚未完成。"),
    }
    if method == "scan-summary" {
        return Ok(lock(&scan.summary).clone());
    }
    let mut db = database(scan.dir.path())?;
    let tx = db.transaction()?;
    let result = match method {
        "select" => select(&tx, arg)?,
        "selection" => summary(&tx)?,
        "scan-page" => page(&tx, arg)?,
        "freeze" => freeze(&scan, &tx, arg)?,
        _ => bail!("未知的扫描操作。"),
    };
    tx.commit()?;
    Ok(result)
}

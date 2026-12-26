use super::*;
use std::io::{BufRead, Seek};

static CACHE: Lazy<Mutex<Option<Arc<Store>>>> = Lazy::new(|| Mutex::new(None));
pub(super) fn clear() {
    if let Ok(mut cached) = CACHE.try_lock() {
        cached.take();
    }
}
pub(super) struct Store {
    pub dir: TempDir,
    pub listing: Value,
    pub size: u64,
    pub mtime: i64,
}

impl Store {
    fn unchanged(&self, path: &Path) -> Result<bool> {
        let meta = fs::metadata(path)?;
        Ok(self.size == meta.len() && self.mtime == modified(&meta)?)
    }
}

fn exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM central WHERE name=? AND directory=0)",
        [name],
        |r| r.get(0),
    )?)
}

fn batch(
    db: &Connection,
    reader: &mut archive::Reader,
    batch_id: &str,
    local: &Value,
    cancel: &AtomicBool,
    offset: &mut u64,
) -> Result<Value> {
    segment(batch_id)?;
    let prefix = format!("opai/batches/{batch_id}/");
    let mut manifest = tempfile::tempfile()?;
    let digest = reader.extract(
        db,
        &format!("{prefix}manifest.jsonl"),
        &mut manifest,
        MAX_MANIFEST,
        cancel,
    )?;
    manifest.rewind()?;
    let mut input = BufReader::new(manifest);
    let mut buffer = Vec::with_capacity(2048);
    let (mut count, mut bytes) = (0u64, 0u64);
    let mut header = Value::Null;
    let mut end = false;
    let mut insert=db.prepare("INSERT INTO files(id,name,extension,size,mtime,path,volume,batch,entry,archive,version,previous,sha,ordinal,crc)
        SELECT ?1,?2,?3,size,?4,?5,?6,?7,?8,name,?9,?10,?11,ordinal,crc FROM central WHERE name=?12 AND size=?13 AND crc=?14 AND directory=0")?;
    loop {
        check_cancel(cancel)?;
        buffer.clear();
        let length = (&mut input)
            .take((MAX_LINE + 1) as u64)
            .read_until(b'\n', &mut buffer)?;
        if length == 0 {
            break;
        }
        ensure!(length <= MAX_LINE && !end, "清单记录过长或顺序无效。");
        let row: Value = serde_json::from_slice(&buffer).context("备份清单 JSON 无效。")?;
        match text(&row["type"]) {
            "batch" => {
                ensure!(
                    header.is_null() && row["batchId"] == batch_id && row["formatVersion"] == 1,
                    "批次头无效。"
                );
                header = row;
            }
            "file" => {
                ensure!(
                    !header.is_null() && row["batchId"] == batch_id,
                    "文件批次不匹配。"
                );
                let path = text(&row["path"]);
                let name = path
                    .rsplit(['\\', '/'])
                    .next()
                    .context("清单缺少文件名。")?;
                let entry = text(&row["entryId"]);
                let archive = text(&row["zipEntry"]);
                let sha = text(&row["sha256"]);
                let size = row["size"].as_u64().context("清单文件大小无效。")?;
                let mtime = row["mtime"].as_f64().context("清单时间无效。")?.round() as i64;
                let crc = row["crc32"].as_u64().context("清单校验值无效。")?;
                let version = row["version"]
                    .as_i64()
                    .filter(|i| *i >= 1)
                    .context("清单版本无效。")?;
                ensure!(
                    !entry.is_empty()
                        && !name.is_empty()
                        && archive.starts_with(&format!("files/{batch_id}/"))
                        && sha.len() == 64
                        && sha.bytes().all(|b| b.is_ascii_hexdigit()),
                    "清单文件字段无效。"
                );
                let inserted = insert.execute(params![
                    format!("z{offset}"),
                    name,
                    index::display_ext(name),
                    mtime,
                    path,
                    row["volume"].as_str(),
                    batch_id,
                    entry,
                    version,
                    row["versionOf"].as_str(),
                    sha.to_ascii_lowercase(),
                    archive,
                    size,
                    crc
                ])?;
                ensure!(inserted == 1, "清单记录与 ZIP 条目不一致。");
                count += 1;
                bytes += size;
                *offset += 1;
            }
            "summary" => {
                ensure!(
                    !header.is_null() && row["files"] == count && row["bytes"] == bytes,
                    "清单统计不一致。"
                );
                end = true;
            }
            _ => bail!("清单记录类型无效。"),
        }
    }
    ensure!(end, "批次清单不完整。");
    header["files"] = json!(count);
    header["bytes"] = json!(bytes);
    let name = format!("{prefix}credential.bin");
    let mut credential = Vec::new();
    let raw = if exists(db, &name)? {
        reader.extract(db, &name, &mut credential, CHUNK as u64, cancel)?;
        Some(credential.as_slice())
    } else {
        None
    };
    Ok(machine::info(&header, &digest, raw, local))
}

pub(super) fn build(path: &Path, cancel: &AtomicBool) -> Result<Store> {
    check_path(path)?;
    let meta = fs::metadata(path)?;
    let dir = temp_index()?;
    let mut conn = database(dir.path())?;
    let db = conn.transaction()?;
    index::create(&db)?;
    let mut reader = archive::Reader::open(path)?;
    reader.catalog(&db, cancel)?;
    let format = if exists(&db, "opai/format.json")? {
        let mut format = Vec::new();
        reader.extract(&db, "opai/format.json", &mut format, CHUNK as u64, cancel)?;
        let value: Value = serde_json::from_slice(&format)?;
        ensure!(
            value["app"] == "opai" && value["kind"] == "backup" && value["formatVersion"] == 1,
            "不支持的 opai 备份格式。"
        );
        "opai"
    } else {
        "plain"
    };
    let mut offset = 0u64;
    let mut warnings = Vec::new();
    let mut batches = Vec::new();
    if format == "opai" {
        let local = machine::hardware();
        let mut stmt=db.prepare("SELECT name FROM central WHERE name GLOB 'opai/batches/*/manifest.jsonl' ORDER BY ordinal")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let name: String = row.get(0)?;
            let id = name
                .trim_start_matches("opai/batches/")
                .trim_end_matches("/manifest.jsonl");
            ensure!(batches.len() < 1024, "批次数量过多。");
            let info = batch(&db, &mut reader, id, &local, cancel, &mut offset)?;
            batches.push(info);
        }
    }
    {
        let mut stmt = db.prepare(
            "SELECT name,mtime,size,ordinal,crc FROM central WHERE directory=0
            AND NOT EXISTS (SELECT 1 FROM files WHERE archive=central.name) ORDER BY ordinal",
        )?;
        let mut rows = stmt.query([])?;
        let mut insert=db.prepare("INSERT INTO files(id,name,extension,path,archive,mtime,size,ordinal,crc) VALUES(?1,?2,?3,?4,?4,?5,?6,?7,?8)")?;
        while let Some(row) = rows.next()? {
            check_cancel(cancel)?;
            let archive: String = row.get(0)?;
            if format == "opai" {
                if archive.starts_with("opai/") {
                    continue;
                }
                if archive.starts_with("files/") {
                    if warnings.len() < 20 {
                        warnings.push(format!("未列入清单的条目：{archive}"));
                    }
                    continue;
                }
            }
            let name = archive.rsplit(['\\', '/']).next().unwrap_or_default();
            insert.execute(params![
                format!("z{offset}"),
                name,
                index::display_ext(name),
                archive,
                row.get::<_, i64>(1)?,
                row.get::<_, u64>(2)?,
                row.get::<_, u64>(3)?,
                row.get::<_, u32>(4)?
            ])?;
            offset += 1;
        }
    }
    let bytes: u64 = db.query_row("SELECT coalesce(sum(size),0) FROM files", [], |r| r.get(0))?;
    db.commit()?;
    let listing = json!({"zipPath":path,"format":format,"totalFiles":offset,"totalBytes":bytes,"batches":batches,"warnings":warnings});
    let store = Store {
        dir,
        listing,
        size: meta.len(),
        mtime: modified(&meta)?,
    };
    ensure!(store.unchanged(path)?, "压缩包已变更，请重新加载。");
    Ok(store)
}

fn cached(path: &Path, refresh: bool) -> Result<Arc<Store>> {
    let mut cache = lock(&CACHE);
    if !refresh {
        if let Some(store) = cache
            .as_ref()
            .filter(|s| Path::new(text(&s.listing["zipPath"])) == path)
        {
            ensure!(store.unchanged(path)?, "压缩包已变更，请重新加载。");
            return Ok(store.clone());
        }
    }
    let store = Arc::new(build(path, &AtomicBool::new(false))?);
    *cache = Some(store.clone());
    Ok(store)
}

fn selection(db: &Connection, request: &Value) -> Result<(u64, u64)> {
    ensure!(
        matches!(text(&request["mode"]), "custom" | "original"),
        "请选择还原方式。"
    );
    let entries = &request["entries"];
    db.execute_batch("CREATE TEMP TABLE chosen(id TEXT PRIMARY KEY);")?;
    if entries["all"] == true {
        db.execute(
            &format!(
                "INSERT INTO chosen SELECT id FROM files WHERE {}",
                index::FILTER
            ),
            [text(&entries["query"]["search"]).trim()],
        )?;
    } else {
        let ids = entries.as_array().context("请选择还原文件。")?;
        ensure!(ids.len() <= 10000, "手动选择过多，请选择全部筛选结果。");
        let mut insert = db.prepare("INSERT INTO chosen SELECT id FROM files WHERE id=?")?;
        for id in ids {
            ensure!(
                insert.execute([text(id)])? == 1,
                "所选条目不存在，请重新加载。"
            );
        }
    }
    let (count, bytes): (u64, u64) = db.query_row(
        "SELECT count(*),coalesce(sum(size),0) FROM files JOIN chosen USING(id)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    ensure!(count > 0, "请选择还原文件。");
    ensure!(bytes <= MAX_RESTORE, "本次还原总量超过 64 GiB。");
    Ok((count, bytes))
}

struct Item {
    id: String,
    path: String,
    size: u64,
    mtime: i64,
    volume: Option<String>,
    batch: Option<String>,
    entry: String,
    sha: Option<String>,
}
const SELECTED:&str="SELECT files.id,path,size,mtime,volume,batch,archive,sha FROM files JOIN chosen USING(id) ORDER BY files.rowid";
fn item(row: &rusqlite::Row<'_>) -> rusqlite::Result<Item> {
    Ok(Item {
        id: row.get(0)?,
        path: row.get(1)?,
        size: row.get(2)?,
        mtime: row.get(3)?,
        volume: row.get(4)?,
        batch: row.get(5)?,
        entry: row.get(6)?,
        sha: row.get(7)?,
    })
}

fn relative(path: &str, manifest: bool) -> Result<PathBuf> {
    let mut value = path.replace('/', "\\");
    if manifest {
        absolute(path)?;
        value = if let Some(unc) = value.strip_prefix("\\\\") {
            format!("UNC\\{unc}")
        } else {
            format!("{}\\{}", &value[0..1].to_ascii_uppercase(), &value[3..])
        };
    }
    for part in value.split('\\') {
        segment(part)?;
    }
    Ok(PathBuf::from(value))
}

struct Targets<'a> {
    directory: Option<PathBuf>,
    zip: PathBuf,
    batches: HashMap<&'a str, &'a Value>,
    drives: Value,
}

impl<'a> Targets<'a> {
    fn new(store: &'a Store, request: &Value) -> Result<Self> {
        let directory = if request["mode"] == "custom" {
            Some(absolute(text(&request["targetDirectory"]))?)
        } else {
            None
        };
        let drives = if directory.is_none() {
            drives()?
        } else {
            Value::Null
        };
        let batches = store.listing["batches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| (text(&b["batchId"]), b))
            .collect();
        Ok(Self {
            directory,
            zip: absolute(text(&request["zipPath"]))?,
            batches,
            drives,
        })
    }

    fn target(&self, row: &Item) -> Result<PathBuf> {
        let path = if let Some(root) = &self.directory {
            root.join(relative(&row.path, row.batch.is_some())?)
        } else {
            let batch = row
                .batch
                .as_deref()
                .and_then(|id| self.batches.get(id))
                .context("未找到来源凭据，只能还原到指定目录。")?;
            ensure!(
                batch["verdict"] == "match",
                "来源校验未通过：{}",
                text(&batch["verdictReason"])
            );
            let original = absolute(&row.path)?;
            let volume = row
                .volume
                .as_deref()
                .filter(|v| !v.is_empty())
                .context("缺少来源卷标识。")?;
            ensure!(
                index::volume(&self.drives, &row.path)
                    .is_some_and(|id| id.eq_ignore_ascii_case(volume)),
                "原磁盘卷不匹配或不可用。"
            );
            original
        };
        ensure!(
            path.to_string_lossy().to_lowercase() != self.zip.to_string_lossy().to_lowercase(),
            "还原目标不能覆盖当前压缩包。"
        );
        check_path(&path)?;
        ensure!(!path.is_dir(), "同名目录已存在。");
        Ok(path)
    }
}

fn check(store: &Store, request: &Value) -> Result<Value> {
    let db = database(store.dir.path())?;
    let (total, _) = selection(&db, request)?;
    let targets = Targets::new(store, request)?;
    let mut stmt = db.prepare(SELECTED)?;
    let mut rows = Vec::new();
    let mut blocked_batches = HashMap::new();
    let (mut blocked, mut conflicts) = (0u64, 0u64);
    for item in stmt.query_map([], item)? {
        let row = item?;
        let (status, target, reasons) = match targets.target(&row) {
            Ok(path) if path.try_exists()? => {
                conflicts += 1;
                ("conflict", Some(path), vec![])
            }
            Ok(_) => continue,
            Err(e) => {
                blocked += 1;
                if let Some(batch) = row
                    .batch
                    .as_deref()
                    .and_then(|id| targets.batches.get(id))
                    .filter(|b| b["verdict"] != "match")
                {
                    blocked_batches.insert(text(&batch["batchId"]),json!({"batchId":batch["batchId"],"verdict":batch["verdict"],"reason":batch["verdictReason"]}));
                }
                ("blocked", None, vec![e.to_string()])
            }
        };
        if rows.len() < 200 {
            rows.push(json!({"entryId":row.id,"path":row.path,"targetPath":target,"status":status,"reasons":reasons,"conflictWith":target}));
        }
    }
    Ok(
        json!({"mode":request["mode"],"rows":rows,"total":total,"ok":total-blocked,"blocked":blocked,"conflicts":conflicts,
        "originalAllowed":request["mode"]=="original"&&blocked==0,"blockedBatches":blocked_batches.into_values().collect::<Vec<_>>()}),
    )
}

fn renamed(path: &Path) -> Result<PathBuf> {
    let stem = path
        .file_stem()
        .context("目标文件名无效。")?
        .to_string_lossy();
    let ext = path
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    for i in 1..=100000 {
        let candidate = path.with_file_name(format!("{stem} ({i}){ext}"));
        if !candidate.try_exists()? {
            return Ok(candidate);
        }
    }
    bail!("无法生成不重复的文件名。")
}

fn restore_item(
    targets: &Targets<'_>,
    row: &Item,
    db: &Connection,
    reader: &mut archive::Reader,
    policy: &str,
    cancel: &AtomicBool,
) -> Result<bool> {
    let mut target = targets.target(row)?;
    let exists = target.try_exists()?;
    if exists {
        match policy {
            "skip" => return Ok(false),
            "rename" => target = renamed(&target)?,
            _ => {}
        }
    }
    let dir = target.parent().context("目标目录无效。")?;
    fs::create_dir_all(dir)?;
    check_path(&target)?;
    ensure!(
        fs2::available_space(io_path(dir))? >= row.size + (512 << 20),
        "目标磁盘剩余空间不足。"
    );
    let mut pending = tempfile::Builder::new()
        .prefix(".opai-")
        .suffix(".tmp")
        .tempfile_in(io_path(dir))?;
    let digest = reader.extract(db, &row.entry, &mut pending, row.size, cancel)?;
    ensure!(
        row.sha.as_ref().map_or(true, |sha| sha == &digest),
        "SHA-256 校验失败。"
    );
    let ms = Duration::from_millis(row.mtime.unsigned_abs());
    if let Some(time) = if row.mtime < 0 {
        UNIX_EPOCH.checked_sub(ms)
    } else {
        UNIX_EPOCH.checked_add(ms)
    } {
        pending.as_file().set_modified(time)?;
    }
    pending.as_file().sync_all()?;
    check_cancel(cancel)?;
    check_path(&target)?;
    if policy == "overwrite" && exists {
        pending.persist(io_path(&target))?;
    } else {
        pending.persist_noclobber(io_path(&target))?;
    }
    Ok(true)
}

pub(super) fn run(worker: &mut task::Worker, request: &Value) -> Result<()> {
    let zip = absolute(text(&request["zipPath"]))?;
    worker.zip = json!(zip);
    worker.phase("verifying", "校验备份清单与来源凭据")?;
    if let Some(store) = lock(&CACHE)
        .as_ref()
        .filter(|s| Path::new(text(&s.listing["zipPath"])) == zip)
    {
        ensure!(store.unchanged(&zip)?, "压缩包已变更，请重新加载。");
    }
    let store = build(&zip, worker.cancel())?;
    let db = database(store.dir.path())?;
    let (files, bytes) = selection(&db, request)?;
    worker.totals(files, bytes);
    let targets = Targets::new(&store, request)?;
    worker.output = json!(targets.directory);
    let mut reader = archive::Reader::open(&zip)?;
    let policy = conflict_policy(&request["conflict"]);
    worker.phase("extracting", "还原文件")?;
    let mut statement = db.prepare(SELECTED)?;
    for item in statement.query_map([], item)? {
        let row = item?;
        worker.current(&row.path)?;
        let (status, reason) =
            match restore_item(&targets, &row, &db, &mut reader, policy, worker.cancel()) {
                Ok(true) => ("ok", None),
                Ok(false) => ("skipped", Some("同名文件已存在。".to_owned())),
                Err(e) => ("failed", Some(format!("{e:#}"))),
            };
        worker.record(
            &row.path,
            row.size,
            status,
            reason.as_deref(),
            Some(&row.entry),
            row.batch.as_deref(),
        )?;
    }
    Ok(())
}

pub(super) fn handle(method: &str, first: &Value, query: &Value) -> Result<Value> {
    let path = absolute(if method == "check-restore" {
        text(&first["zipPath"])
    } else {
        text(first)
    })?;
    let store = cached(&path, method == "zip")?;
    match method {
        "zip" => Ok(store.listing.clone()),
        "restore-page" => {
            let mut page = index::page(&database(store.dir.path())?, query)?;
            for name in ["batches", "format", "warnings"] {
                page[name] = store.listing[name].clone();
            }
            Ok(page)
        }
        "check-restore" => check(&store, first),
        _ => bail!("未知的还原操作。"),
    }
}

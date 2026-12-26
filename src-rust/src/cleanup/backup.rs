use super::*;
use rusqlite::OptionalExtension;
use std::io::Seek;

fn line(output: &mut File, value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    ensure!(bytes.len() <= MAX_LINE, "文件路径过长，超过清单单行限制。");
    output.write_all(&bytes)?;
    ensure!(
        output.stream_position()? <= MAX_MANIFEST,
        "清单超出大小限制，请分批备份。"
    );
    Ok(())
}

fn entry_name(batch: &str, path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let prefix = if let Some(unc) = normalized.strip_prefix("//") {
        format!("UNC/{unc}")
    } else {
        format!(
            "{}/{}",
            normalized[..1].to_ascii_uppercase(),
            &normalized[3..]
        )
    };
    format!("files/{batch}/{prefix}")
}

fn verify(
    db: &Connection,
    path: &Path,
    manifest: &str,
    digest: &str,
    worker: &mut task::Worker,
) -> Result<()> {
    let work = temp_index()?;
    let mut catalog = database(work.path())?;
    let mut reader = archive::Reader::open(path)?;
    let tx = catalog.transaction()?;
    reader.catalog(&tx, worker.cancel())?;
    ensure!(
        reader.extract(
            &tx,
            manifest,
            &mut io::sink(),
            MAX_MANIFEST,
            worker.cancel()
        )? == digest,
        "备份清单验证失败。"
    );
    let mut stmt = db.prepare("SELECT path,archive,size,sha FROM written")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let (source, name, size, sha): (String, String, u64, String) =
            (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        worker.current(&source)?;
        let actual = reader.extract(&tx, &name, &mut io::sink(), size, worker.cancel())?;
        ensure!(actual == sha, "ZIP 归档数据校验失败：{source}");
    }
    Ok(())
}

fn delete_only(worker: &mut task::Worker, db: &Connection) -> Result<()> {
    worker.phase("deleting", "永久删除所选文件")?;
    let mut statement = db.prepare("SELECT path,size,mtime FROM files")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        worker.delete(
            &row.get::<_, String>(0)?,
            row.get(1)?,
            row.get(2)?,
            None,
            None,
            None,
        )?;
    }
    Ok(())
}

pub(super) fn run(worker: &mut task::Worker, snapshot: index::Frozen) -> Result<()> {
    let summary = &snapshot.summary;
    let files = summary["files"].as_u64().context("文件清单无效。")?;
    let bytes = summary["bytes"].as_u64().context("文件清单无效。")?;
    worker.totals(files, bytes);
    let mut conn = database(snapshot.dir.path())?;
    if summary["kind"] == "delete" {
        return delete_only(worker, &conn);
    }
    let delete_after = summary["kind"] == "backup-delete";
    let path = absolute(text(&summary["zipPath"]))?;
    let dir = path.parent().context("请指定备份目录。")?;
    check_path(&path)?;
    fs::create_dir_all(dir)?;
    check_path(&path)?;
    let existing = if path.try_exists()? {
        ensure!(summary["append"] == true, "目标压缩包已存在。");
        Some(restore::build(&path, worker.cancel())?)
    } else {
        None
    };
    let db = conn.transaction()?;
    db.execute_batch(
        "CREATE TABLE written(path TEXT,size INTEGER,mtime INTEGER,archive TEXT,sha TEXT);",
    )?;
    let old = existing
        .as_ref()
        .map(|s| database(s.dir.path()))
        .transpose()?;
    let mut base = if existing.is_some() {
        Some(archive::Reader::open(&path)?)
    } else {
        None
    };
    let old_size = existing.as_ref().map(|e| e.size).unwrap_or(0);
    ensure!(
        fs2::available_space(io_path(dir))? >= old_size.saturating_add(512 << 20),
        "目标磁盘剩余空间不足。"
    );
    let mut pending = tempfile::Builder::new()
        .prefix(".opai-backup-")
        .suffix(".tmp")
        .tempfile_in(io_path(dir))?;
    let mut writer = archive::Writer::new(pending.as_file_mut(), base.as_mut(), worker.cancel())?;
    drop(base);
    let batch = uuid();
    let version = env!("CARGO_PKG_VERSION");
    let now_ms = Utc::now().timestamp_millis();
    let created = timestamp(now_ms);
    worker.phase("writing", "写入 ZIP")?;
    if existing
        .as_ref()
        .map_or(true, |s| s.listing["format"] != "opai")
    {
        let data = serde_json::to_vec(
            &json!({"app":"opai","kind":"backup","formatVersion":1,"toolVersion":version,"createdAt":created}),
        )?;
        writer.add(
            "opai/format.json",
            &mut data.as_slice(),
            data.len() as u64,
            now_ms,
            worker.cancel(),
        )?;
    }
    let mut manifest = tempfile::tempfile()?;
    line(
        &mut manifest,
        &json!({"type":"batch","formatVersion":1,"toolVersion":version,"batchId":batch,
        "createdAt":created,"machineName":std::env::var("COMPUTERNAME").unwrap_or_default(),"credentialVersion":1,
        "roots":[],"files":files,"bytes":bytes}),
    )?;
    let mut successful = 0u64;
    let mut written = 0u64;
    {
        let mut select = db.prepare("SELECT path,size,mtime,volume FROM files")?;
        let mut rows = select.query([])?;
        let mut insert = db.prepare("INSERT INTO written VALUES(?,?,?,?,?)")?;
        while let Some(row) = rows.next()? {
            let (source, size, mtime, volume): (String, u64, i64, Option<String>) =
                (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
            worker.current(&source)?;
            let previous:Option<(String,i64)>=match old.as_ref(){
                None=>None,
                Some(store)=>store.query_row("SELECT entry,version FROM files WHERE path=? COLLATE NOCASE AND entry IS NOT NULL ORDER BY version DESC LIMIT 1",
                    [&source],|r|Ok((r.get(0)?,r.get(1)?))).optional()?,
            };
            if previous.is_some() && summary["conflict"] == "skip" {
                worker.record(
                    &source,
                    size,
                    "skipped",
                    Some("ZIP 中已存在同名文件。"),
                    None,
                    Some(&batch),
                )?;
                continue;
            }
            let mut file = match task::source(&source, size, mtime).and_then(|p| Ok(File::open(p)?))
            {
                Ok(file) => file,
                Err(e) => {
                    worker.record(
                        &source,
                        size,
                        "failed",
                        Some(&e.to_string()),
                        None,
                        Some(&batch),
                    )?;
                    continue;
                }
            };
            if size > MAX_ENTRY {
                worker.record(
                    &source,
                    size,
                    "failed",
                    Some("文件超过 16 GiB 上限。"),
                    None,
                    Some(&batch),
                )?;
                continue;
            }
            let entry = entry_name(&batch, &source);
            let (sha, crc) = writer.add(&entry, &mut file, size, mtime, worker.cancel())?;
            ensure!(
                modified(&file.metadata()?)? == mtime,
                "备份期间源文件发生变化：{source}"
            );
            let (previous_id, number) = if let Some((id, number)) = previous {
                (Some(id), number.checked_add(1).context("历史版本号过大。")?)
            } else {
                (None, 1)
            };
            line(
                &mut manifest,
                &json!({"type":"file","entryId":uuid(),"batchId":batch,"path":source,
                "pathKind":if source.starts_with("\\\\"){"unc"}else{"drive"},"volume":volume,
                "zipEntry":entry,"size":size,"mtime":mtime,"sha256":sha,"crc32":crc,"version":number,"versionOf":previous_id}),
            )?;
            insert.execute(params![source, size, mtime, entry, sha])?;
            worker.staged(size);
            successful += 1;
            written += size;
        }
    }
    if successful == 0 {
        if existing.is_some() {
            worker.zip = json!(path);
        }
        return Ok(());
    }
    line(
        &mut manifest,
        &json!({"type":"summary","files":successful,"bytes":written}),
    )?;
    let length = manifest.stream_position()?;
    manifest.rewind()?;
    let manifest_name = format!("opai/batches/{batch}/manifest.jsonl");
    let (digest, _) = writer.add(
        &manifest_name,
        &mut manifest,
        length,
        now_ms,
        worker.cancel(),
    )?;
    let credential = machine::protect(&batch, &digest)?;
    writer.add(
        &format!("opai/batches/{batch}/credential.bin"),
        &mut credential.as_bytes(),
        credential.len() as u64,
        now_ms,
        worker.cancel(),
    )?;
    writer.finish(worker.cancel())?;
    worker.phase("verifying", "校验压缩包与文件摘要")?;
    verify(&db, pending.path(), &manifest_name, &digest, worker)?;
    worker.phase("committing", "保存压缩包")?;
    check_path(&path)?;
    // Windows cannot release the previous archive's TempDir while its index is open.
    drop(old);
    if let Some(existing) = existing {
        let meta = fs::metadata(&path)?;
        ensure!(
            meta.len() == existing.size && modified(&meta)? == existing.mtime,
            "原压缩包已变更，已停止追加。"
        );
        pending.persist(io_path(&path))?;
    } else {
        pending.persist_noclobber(io_path(&path))?;
    }
    worker.zip = json!(path);
    worker.output = json!(dir);
    if delete_after {
        worker.phase("verifying", "删除前再次验证已保存的压缩包")?;
        verify(&db, &path, &manifest_name, &digest, worker)?;
        worker.phase("deleting", "删除已备份文件")?;
    }
    let mut statement = db.prepare("SELECT path,size,mtime,archive,sha FROM written")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (source, size, mtime, entry, sha): (String, u64, i64, String, String) = (
            row.get(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get(4)?,
        );
        worker.committed(size);
        if delete_after {
            worker.delete(&source, size, mtime, Some(&sha), Some(&entry), Some(&batch))?;
        } else {
            worker.record(&source, size, "ok", None, Some(&entry), Some(&batch))?;
        }
    }
    Ok(())
}

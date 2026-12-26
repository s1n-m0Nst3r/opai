use anyhow::{bail, ensure, Context, Result};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, Write},
    os::windows::fs::OpenOptionsExt,
    path::PathBuf,
    sync::Mutex,
};
use uuid::Uuid;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

static SERIAL: Mutex<()> = Mutex::new(());
const LIMIT: usize = 1024 * 1024;
const CONFLICT: &str = "hosts 文件已被其他程序修改或删除，请刷新后重新编辑。";

pub struct Store {
    pub path: PathBuf,
    data: PathBuf,
}

fn decode(bytes: &[u8]) -> String {
    if let Some((encoding, skip)) = encoding_rs::Encoding::for_bom(bytes) {
        return encoding
            .decode_without_bom_handling(&bytes[skip..])
            .0
            .into_owned();
    }
    std::str::from_utf8(bytes)
        .map(str::to_owned)
        .unwrap_or_else(|_| encoding_rs::GB18030.decode(bytes).0.into_owned())
}

fn contents(file: &File) -> Result<Vec<u8>> {
    ensure!(file.metadata()?.is_file(), "hosts 路径不是普通文件。");
    let mut bytes = Vec::new();
    file.take(LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= LIMIT, "hosts 文件超过 1 MB，暂不支持编辑。");
    Ok(bytes)
}

fn fields(args: &[Value]) -> Result<(&str, &str)> {
    let text = args
        .first()
        .and_then(Value::as_str)
        .context("无效的 hosts 内容。")?
        .trim_start_matches('\u{feff}');
    let digest = args
        .get(1)
        .and_then(Value::as_str)
        .context("缺少 hosts 校验信息。")?;
    ensure!(
        text.len() <= LIMIT && !text.contains('\0'),
        "hosts 内容超过 1 MB 或包含空字符。"
    );
    ensure!(
        digest.is_empty() || (digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit())),
        "无效的 hosts 校验信息。"
    );
    Ok((text, digest))
}

fn write_all(file: &mut File, data: &[u8]) -> io::Result<()> {
    file.rewind()?;
    file.write_all(data)?;
    file.set_len(data.len() as u64)?;
    file.sync_all()
}

impl Store {
    pub fn system() -> Self {
        Self {
            path: crate::platform::system_dir(false).join(r"drivers\etc\hosts"),
            data: crate::data_dir(),
        }
    }

    fn draft(&self) -> PathBuf {
        self.data.join("hosts-draft.json")
    }
    fn backups(&self) -> PathBuf {
        self.data.join("hosts-backups")
    }

    fn backup_files(&self) -> Vec<PathBuf> {
        let mut paths = fs::read_dir(self.backups())
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|s| s.starts_with("hosts-") && s.ends_with(".bak"))
            })
            .map(|e| e.path())
            .collect::<Vec<_>>();
        paths.sort_unstable_by(|a, b| b.cmp(a));
        paths
    }

    fn load(&self) -> Result<Value> {
        let mut content = String::new();
        let mut digest = String::new();
        let mut modified: Option<DateTime<Utc>> = None;
        let exists = match File::open(&self.path) {
            Ok(f) => {
                let bytes = contents(&f)?;
                digest = hex::encode(Sha256::digest(&bytes));
                content = decode(&bytes);
                modified = f.metadata()?.modified().ok().map(Into::into);
                true
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        let writable = if exists {
            OpenOptions::new().write(true).open(&self.path).is_ok()
        } else {
            // Check FILE_ADD_FILE on the directory without creating a probe file.
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_ADD_FILE, FILE_FLAG_BACKUP_SEMANTICS,
            };
            OpenOptions::new()
                .read(true)
                .access_mode(FILE_ADD_FILE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(self.path.parent().unwrap())
                .is_ok()
        };
        let draft = File::open(self.draft())
            .ok()
            .and_then(|f| {
                serde_json::from_reader::<_, Value>(f.take((LIMIT * 6 + 1024) as u64)).ok()
            })
            .and_then(|v| {
                if v["version"] == 1
                    && v["digest"] == digest
                    && v["savedAt"].is_string()
                    && v["content"]
                        .as_str()
                        .is_some_and(|s| s.len() <= LIMIT && !s.contains('\0'))
                {
                    Some(json!({"content":v["content"],"savedAt":v["savedAt"]}))
                } else {
                    let _ = fs::remove_file(self.draft());
                    None
                }
            });
        Ok(
            json!({"path":self.path,"content":content,"exists":exists,"writable":writable,
            "digest":digest,"modifiedAt":modified,"backupDirectory":self.backups(),
            "lastBackup":self.backup_files().first(),"canElevate":true,"draft":draft}),
        )
    }

    fn save(&self, args: &[Value]) -> Result<Value> {
        let (text, expected) = fields(args)?;
        let creating = expected.is_empty();
        let mut file = match OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(FILE_SHARE_READ)
            .create_new(creating)
            .open(&self.path)
        {
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::AlreadyExists | io::ErrorKind::NotFound
                ) =>
            {
                bail!(CONFLICT)
            }
            result => result?,
        };
        let before = contents(&file)?;
        if !creating {
            ensure!(hex::encode(Sha256::digest(&before)) == expected, CONFLICT);
            fs::create_dir_all(self.backups())?;
            let name = format!(
                "hosts-{}-{}.bak",
                Utc::now().format("%Y-%m-%dT%H-%M-%S-%fZ"),
                Uuid::new_v4()
            );
            let mut backup = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(self.backups().join(name))?;
            backup.write_all(&before)?;
            backup.sync_all()?;
        }
        if let Err(error) = write_all(&mut file, text.as_bytes()) {
            if creating {
                drop(file);
                fs::remove_file(&self.path)?;
            } else {
                write_all(&mut file, &before)
                    .context("保存和回滚均失败，请从 hosts 备份目录恢复。")?;
            }
            return Err(error.into());
        }
        drop(file);
        for old in self.backup_files().into_iter().skip(10) {
            let _ = fs::remove_file(old);
        }
        let _ = fs::remove_file(self.draft());
        self.load()
    }

    pub fn handle(&self, method: &str, args: &[Value]) -> Result<Value> {
        let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        match method {
            "load" => self.load(),
            "save" => self.save(args),
            "clearDraft" => {
                if self.draft().try_exists()? {
                    fs::remove_file(self.draft())?;
                }
                Ok(Value::Null)
            }
            "elevate" => {
                if !matches!(args, [Value::Null, Value::Null]) {
                    let (content, digest) = fields(args)?;
                    let mut draft = tempfile::NamedTempFile::new_in(&self.data)?;
                    serde_json::to_writer(
                        draft.as_file_mut(),
                        &json!({"version":1,"content":content,"digest":digest,"savedAt":Utc::now()}),
                    )?;
                    draft.as_file().sync_all()?;
                    draft
                        .persist(self.draft())
                        .context("无法暂存当前修改，未执行重启。")?;
                }
                Ok(Value::Null)
            }
            _ => bail!("未知的 hosts 操作。"),
        }
    }
}

pub fn error_code(error: &anyhow::Error) -> &'static str {
    match error.downcast_ref::<io::Error>().map(io::Error::kind) {
        Some(io::ErrorKind::PermissionDenied) => "permission",
        Some(_) => "unavailable",
        None if error.to_string() == CONFLICT => "conflict",
        _ => "invalid",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn backups_drafts_and_conflicts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store {
            path: dir.path().join("hosts"),
            data: dir.path().to_owned(),
        };
        let original = b"\xff\xfe#\x00\r\x00\n\x00";
        fs::write(&store.path, original)?;
        let loaded = store.load()?;
        assert_eq!(loaded["content"], "#\r\n");
        let args = [json!("127.0.0.1 test.local\r\n"), loaded["digest"].clone()];
        store.handle("elevate", &args)?;
        assert_eq!(store.load()?["draft"]["content"], args[0]);
        let saved = store.save(&args)?;
        assert_eq!(fs::read(saved["lastBackup"].as_str().unwrap())?, original);
        assert!(saved["draft"].is_null());
        assert_eq!(error_code(&store.save(&args).unwrap_err()), "conflict");
        assert_eq!(store.load()?["content"], args[0]);
        assert!(store
            .save(&[json!("bad\0content"), saved["digest"].clone()])
            .is_err());
        Ok(())
    }

    #[test]
    fn missing_and_legacy_encoding() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store {
            path: dir.path().join("hosts"),
            data: dir.path().to_owned(),
        };
        assert_eq!(store.load()?["exists"], false);
        let mut snapshot = store.save(&[json!(""), json!("")])?;
        for n in 0..12 {
            snapshot = store.save(&[json!(format!("# 备注 {n}")), snapshot["digest"].clone()])?;
        }
        assert_eq!(store.backup_files().len(), 10);
        assert_eq!(decode(&[0xd6, 0xd0, 0xce, 0xc4]), "中文");
        Ok(())
    }
}

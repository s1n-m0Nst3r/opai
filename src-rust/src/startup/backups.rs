use anyhow::{anyhow, ensure, Context, Result};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use windows_sys::Win32::{
    Foundation::GENERIC_READ,
    Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    },
};

use super::{
    digest,
    model::{valid_filename, Backup, Change, Entry},
    platform::Scan,
    valid_id, BACKUP_CONFLICT, CONFLICT,
};

const MAX_FILE: u64 = 16 * 1024 * 1024;
const MAX_RECORD: u64 = 1024 * 1024;

#[derive(Default)]
pub(super) struct Records {
    pub backups: HashMap<String, Backup>,
    pub broken: HashSet<String>,
}

fn bounded_read(file: &File, limit: u64) -> Result<Vec<u8>> {
    let info = file.metadata()?;
    ensure!(
        info.is_file()
            && info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && info.len() <= limit,
        "启动项备份文件无效或超出大小限制。"
    );
    let mut bytes = Vec::with_capacity(info.len() as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == info.len(), "{}", CONFLICT);
    Ok(bytes)
}

fn read_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    bounded_read(&file, limit)
}

pub(super) fn read_records(directory: &Path, warnings: &mut Vec<String>) -> Result<Records> {
    let mut records = Records::default();
    let listing = match fs::read_dir(directory) {
        Ok(listing) => listing,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(records),
        Err(error) => return Err(error).context("无法读取启动项备份，未执行任何修改。"),
    };
    for entry in listing {
        let file = entry?;
        let name = file.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".json"))
            .filter(|id| valid_id(id))
        else {
            continue;
        };
        let backup = read_file(&file.path(), MAX_RECORD)
            .ok()
            .and_then(|data| serde_json::from_slice::<Backup>(&data).ok())
            .filter(|backup| backup.valid(id));
        if let Some(backup) = backup {
            records.backups.insert(id.to_owned(), backup);
        } else {
            records.broken.insert(id.to_owned());
            warnings.push(format!("启动项备份无法读取：{id}.json。对应操作已停用。"));
        }
    }
    Ok(records)
}

fn write_exclusive(path: &Path, bytes: &[u8]) -> Result<()> {
    let directory = path.parent().context("启动文件夹位置无效。")?;
    let mut temp = NamedTempFile::new_in(directory)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(path).map_err(|error| {
        if error.error.kind() == ErrorKind::AlreadyExists {
            anyhow!(BACKUP_CONFLICT)
        } else {
            error.error.into()
        }
    })?;
    Ok(())
}

pub(super) fn save(directory: &Path, item: &Entry, change: Change) -> Result<()> {
    let record = Backup {
        version: 1,
        id: item.id(),
        item: item.clone(),
        change,
    };
    ensure!(record.valid(&record.id), "启动项备份格式无效，未执行修改。");
    let data = serde_json::to_vec(&record)?;
    ensure!(
        data.len() as u64 <= MAX_RECORD,
        "启动项备份过大，未执行修改。"
    );
    fs::create_dir_all(directory)?;
    write_exclusive(&directory.join(format!("{}.json", record.id)), &data)
}

pub(super) fn clear(directory: &Path, backup: &Backup) -> Result<()> {
    let remove = |path| match fs::remove_file(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    };
    remove(directory.join(format!("{}.json", backup.id)))?;
    if let Change::File { data_file, .. } = &backup.change {
        remove(directory.join(data_file))?;
    }
    Ok(())
}

fn startup_path(scan: &Scan, item: &Entry) -> Result<PathBuf> {
    let invalid = "启动文件夹位置已变化，未执行修改。";
    let folder = scan
        .folders
        .get(&item.scope)
        .and_then(Option::as_ref)
        .context(invalid)?;
    let file = item.file.as_ref().context(invalid)?;
    let directory = Path::new(folder);
    ensure!(
        directory.is_absolute()
            && valid_filename(&item.name)
            && file.directory.to_lowercase() == folder.to_lowercase()
            && directory.join(&item.name).to_string_lossy().to_lowercase()
                == file.path.to_lowercase(),
        "{}",
        invalid
    );
    Ok(fs::canonicalize(directory)?.join(&item.name))
}

fn checked_copy(directory: &Path, backup: &Backup) -> Result<Vec<u8>> {
    let Change::File {
        data_file,
        digest: expected,
    } = &backup.change
    else {
        return Err(anyhow!(BACKUP_CONFLICT));
    };
    let bytes = read_file(&directory.join(data_file), MAX_FILE)?;
    ensure!(
        &digest(&bytes) == expected,
        "备份内容校验失败，无法修改启动文件。"
    );
    Ok(bytes)
}

pub(super) fn change_file(
    directory: &Path,
    scan: &Scan,
    item: &Entry,
    backup: Option<&Backup>,
    enabled: bool,
) -> Result<()> {
    let path = startup_path(scan, item)?;
    if enabled {
        return write_exclusive(&path, &checked_copy(directory, backup.context(CONFLICT)?)?);
    }

    // Deny writes/renames until we have verified the durable copy. Deletion by the same
    // handle cannot remove a replacement someone else put at the old path.
    let file = OpenOptions::new()
        .access_mode(GENERIC_READ | DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ)
        .open(&path)?;
    let bytes = bounded_read(&file, MAX_FILE).context("仅支持备份不超过 16 MB 的普通启动文件。")?;
    if let Some(original) = backup {
        ensure!(
            checked_copy(directory, original)? == bytes,
            "{}",
            BACKUP_CONFLICT
        );
    } else {
        fs::create_dir_all(directory)?;
        let data_file = format!("{}.startup-file", uuid::Uuid::new_v4());
        let copy = directory.join(&data_file);
        write_exclusive(&copy, &bytes)?;
        let verify_and_save = || {
            ensure!(
                read_file(&copy, MAX_FILE)? == bytes,
                "备份内容校验失败，未修改启动文件。"
            );
            save(
                directory,
                item,
                Change::File {
                    data_file,
                    digest: digest(&bytes),
                },
            )
        };
        if let Err(error) = verify_and_save() {
            let _ = fs::remove_file(copy);
            return Err(error);
        }
    }
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: 1 };
    // SAFETY: the handle remains open and the structure is valid for this synchronous call.
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as isize,
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of_val(&disposition) as u32,
        )
    };
    if result == 0 {
        return Err(std::io::Error::last_os_error()).context("无法禁用该启动文件，已保留备份。");
    }
    Ok(())
}

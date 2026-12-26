//! ZIP/ZIP64 central directories are streamed to disk in both directions.
//! This keeps memory use independent of the number of paths in the archive.
use super::*;
use chrono::{Datelike, TimeZone, Timelike};
use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression};
use sha2::{Digest, Sha256};
use std::io::{Seek, SeekFrom};

const U32MAX: u64 = u32::MAX as u64;
const U16MAX: u64 = u16::MAX as u64;

// ZIP's DOS clock is local time. The manifest keeps a separate, exact UTC timestamp.
#[cfg(windows)]
fn dos_clock(dt: DateTime<Utc>, to_local: bool) -> DateTime<Utc> {
    use std::{ffi::c_void, ptr};
    use windows_sys::Win32::Foundation::SYSTEMTIME;
    #[link(name = "kernel32")]
    extern "system" {
        fn SystemTimeToTzSpecificLocalTime(
            zone: *const c_void,
            utc: *const SYSTEMTIME,
            local: *mut SYSTEMTIME,
        ) -> i32;
        fn TzSpecificLocalTimeToSystemTime(
            zone: *const c_void,
            local: *const SYSTEMTIME,
            utc: *mut SYSTEMTIME,
        ) -> i32;
    }
    let input = SYSTEMTIME {
        wYear: dt.year().clamp(1601, 9999) as u16,
        wMonth: dt.month() as u16,
        wDayOfWeek: 0,
        wDay: dt.day() as u16,
        wHour: dt.hour() as u16,
        wMinute: dt.minute() as u16,
        wSecond: dt.second() as u16,
        wMilliseconds: 0,
    };
    let mut value = input;
    // A null zone selects the active Windows time zone and its daylight-saving rules.
    let converted = unsafe {
        if to_local {
            SystemTimeToTzSpecificLocalTime(ptr::null(), &input, &mut value)
        } else {
            TzSpecificLocalTimeToSystemTime(ptr::null(), &input, &mut value)
        }
    };
    if converted == 0 {
        return dt;
    }
    Utc.with_ymd_and_hms(
        value.wYear as i32,
        value.wMonth as u32,
        value.wDay as u32,
        value.wHour as u32,
        value.wMinute as u32,
        value.wSecond as u32,
    )
    .single()
    .unwrap_or(dt)
}
#[cfg(not(windows))]
fn dos_clock(dt: DateTime<Utc>, _: bool) -> DateTime<Utc> {
    dt
}

fn word(b: &[u8], i: usize) -> u16 {
    u16::from_le_bytes(b[i..i + 2].try_into().unwrap())
}
fn dword(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes(b[i..i + 4].try_into().unwrap())
}
fn qword(b: &[u8], i: usize) -> u64 {
    u64::from_le_bytes(b[i..i + 8].try_into().unwrap())
}
fn read<const N: usize>(r: &mut impl Read) -> io::Result<[u8; N]> {
    let mut bytes = [0u8; N];
    r.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn stream(
    input: &mut impl Read,
    output: &mut impl Write,
    limit: u64,
    cancel: &AtomicBool,
    mut digest: Option<(&mut Sha256, &mut crc32fast::Hasher)>,
) -> Result<()> {
    let mut buf = vec![0u8; CHUNK];
    let mut bytes = 0u64;
    loop {
        check_cancel(cancel)?;
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        ensure!(bytes <= limit, "文件数据超过声明的大小。");
        output.write_all(&buf[..n])?;
        if let Some((hash, crc)) = &mut digest {
            hash.update(&buf[..n]);
            crc.update(&buf[..n]);
        }
    }
    ensure!(bytes == limit, "文件大小与记录不符。");
    Ok(())
}

pub(super) fn transfer(
    input: &mut impl Read,
    output: &mut impl Write,
    size: u64,
    cancel: &AtomicBool,
) -> Result<(String, u32)> {
    let mut hash = Sha256::new();
    let mut crc = crc32fast::Hasher::new();
    stream(input, output, size, cancel, Some((&mut hash, &mut crc)))?;
    Ok((hex::encode(hash.finalize()), crc.finalize()))
}

pub(super) struct Reader {
    file: File,
    offset: u64,
    length: u64,
    count: u64,
}

fn name_of(raw: &[u8], flags: u16) -> Result<String> {
    let name = if let Ok(name) = std::str::from_utf8(raw) {
        name.to_owned()
    } else {
        ensure!(flags & 0x800 == 0, "ZIP 条目名称包含无效 UTF-8。");
        encoding_rs::GBK
            .decode_without_bom_handling_and_without_replacement(raw)
            .context("无法解码 ZIP 文件名。")?
            .into_owned()
    };
    ensure!(
        !name.is_empty() && !name.contains('\0'),
        "ZIP 条目名称无效。"
    );
    Ok(name)
}

impl Reader {
    pub fn open(path: &Path) -> Result<Self> {
        check_path(path)?;
        let mut file = File::open(path)?;
        let size = file.metadata()?.len();
        ensure!(size >= 22, "ZIP 文件不完整。");
        let mut tail = vec![0u8; size.min(65557) as usize];
        file.seek(SeekFrom::End(-(tail.len() as i64)))?;
        file.read_exact(&mut tail)?;
        let pos = (0..=tail.len() - 22)
            .rev()
            .find(|&i| {
                dword(&tail, i) == 0x06054b50 && i + 22 + word(&tail, i + 20) as usize == tail.len()
            })
            .context("找不到 ZIP 中央目录。")?;
        let end = &tail[pos..];
        let mut bound = size - end.len() as u64;
        ensure!(
            dword(end, 4) == 0 && word(end, 8) == word(end, 10),
            "不支持分卷 ZIP。"
        );
        let mut count = word(end, 10) as u64;
        let mut length = dword(end, 12) as u64;
        let mut offset = dword(end, 16) as u64;
        if bound >= 20 {
            file.seek(SeekFrom::Start(bound - 20))?;
            let locator = read::<20>(&mut file)?;
            if dword(&locator, 0) == 0x07064b50 {
                ensure!(
                    dword(&locator, 4) == 0 && dword(&locator, 16) == 1,
                    "不支持分卷 ZIP64。"
                );
                let pos = qword(&locator, 8);
                ensure!(pos <= bound.saturating_sub(76), "ZIP64 目录位置无效。");
                file.seek(SeekFrom::Start(pos))?;
                let row = read::<56>(&mut file)?;
                ensure!(
                    dword(&row, 0) == 0x06064b50
                        && qword(&row, 4) >= 44
                        && qword(&row, 16) == 0
                        && qword(&row, 24) == qword(&row, 32),
                    "ZIP64 目录无效。"
                );
                count = qword(&row, 32);
                length = qword(&row, 40);
                offset = qword(&row, 48);
                bound = pos;
            }
        }
        ensure!(
            count <= MAX_FILES
                && offset <= bound
                && length <= bound - offset
                && count <= length / 46,
            "ZIP 目录越界或条目过多。"
        );
        Ok(Self {
            file,
            offset,
            length,
            count,
        })
    }

    pub fn catalog(&mut self, db: &Connection, cancel: &AtomicBool) -> Result<()> {
        db.execute_batch("CREATE TABLE central(name TEXT PRIMARY KEY, offset INTEGER, compressed INTEGER,
            size INTEGER, method INTEGER, crc INTEGER, mtime INTEGER, ordinal INTEGER, directory INTEGER);")?;
        let mut insert = db.prepare("INSERT INTO central VALUES(?,?,?,?,?,?,?,?,?)")?;
        self.file.seek(SeekFrom::Start(self.offset))?;
        let mut input = BufReader::new((&mut self.file).take(self.length));
        for ordinal in 0..self.count {
            check_cancel(cancel)?;
            let row = read::<46>(&mut input)?;
            ensure!(
                dword(&row, 0) == 0x02014b50 && word(&row, 34) == 0,
                "ZIP 中央目录损坏。"
            );
            let flags = word(&row, 8);
            let method = word(&row, 10);
            ensure!(
                flags & 0x41 == 0 && matches!(method, 0 | 8),
                "不支持加密或此压缩方式的 ZIP。"
            );
            let attrs = dword(&row, 38);
            ensure!(
                attrs >> 28 != 10 && attrs & 0x400 == 0,
                "不允许 ZIP 中的符号链接或重解析点。"
            );
            let mut raw = vec![0; word(&row, 28) as usize];
            input.read_exact(&mut raw)?;
            let name = name_of(&raw, flags)?;
            let mut extra = vec![0; word(&row, 30) as usize];
            input.read_exact(&mut extra)?;
            let mut size = dword(&row, 24) as u64;
            let mut compressed = dword(&row, 20) as u64;
            let mut offset = dword(&row, 42) as u64;
            if [size, compressed, offset].contains(&U32MAX) {
                let mut data = &extra[..];
                let mut found = false;
                while data.len() >= 4 {
                    let n = word(data, 2) as usize;
                    ensure!(4 + n <= data.len(), "ZIP 扩展字段不完整。");
                    if word(data, 0) == 1 {
                        let mut ext = &data[4..4 + n];
                        for field in [&mut size, &mut compressed, &mut offset] {
                            if *field == U32MAX {
                                ensure!(ext.len() >= 8, "ZIP64 条目越界。");
                                *field = qword(ext, 0);
                                ext = &ext[8..];
                            }
                        }
                        found = true;
                        break;
                    }
                    data = &data[4 + n..];
                }
                ensure!(found, "ZIP64 条目缺少扩展字段。");
            }
            let comments = word(&row, 32) as usize;
            if comments > 0 {
                input.read_exact(&mut vec![0; comments])?;
            }
            ensure!(
                size <= MAX_ENTRY && offset < self.offset && compressed <= self.offset - offset,
                "ZIP 条目越界或文件过大。"
            );
            let directory = name.ends_with(['/', '\\']) || attrs & 0x10 != 0;
            let date = word(&row, 14) as u32;
            let time = word(&row, 12) as u32;
            let mtime = Utc
                .with_ymd_and_hms(
                    (date >> 9) as i32 + 1980,
                    (date >> 5) & 15,
                    date & 31,
                    time >> 11,
                    (time >> 5) & 63,
                    (time & 31) * 2,
                )
                .earliest()
                .map(|t| dos_clock(t, false).timestamp_millis())
                .unwrap_or_default();
            insert
                .execute(params![
                    name,
                    offset,
                    compressed,
                    size,
                    method,
                    dword(&row, 16),
                    mtime,
                    ordinal,
                    directory
                ])
                .context("ZIP 目录含重名条目或写入索引失败。")?;
        }
        Ok(())
    }

    pub fn extract(
        &mut self,
        db: &Connection,
        name: &str,
        out: &mut impl Write,
        max: u64,
        cancel: &AtomicBool,
    ) -> Result<String> {
        let (offset,compressed,size,method,crc):(u64,u64,u64,u16,u32)=db.query_row(
            "SELECT offset,compressed,size,method,crc FROM central WHERE name=? AND directory=0",[name],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).with_context(||format!("找不到 ZIP 条目：{name}"))?;
        ensure!(size <= max, "ZIP 条目超过大小限制。");
        self.file.seek(SeekFrom::Start(offset))?;
        let row = read::<30>(&mut self.file)?;
        let flags = word(&row, 6);
        ensure!(
            dword(&row, 0) == 0x04034b50 && flags & 0x41 == 0 && word(&row, 8) == method,
            "ZIP 文件头无效。"
        );
        let mut raw = vec![0; word(&row, 26) as usize];
        self.file.read_exact(&mut raw)?;
        ensure!(name_of(&raw, flags)? == name, "ZIP 文件头中的名称不一致。");
        let pos = self.file.seek(SeekFrom::Current(word(&row, 28) as i64))?;
        ensure!(
            pos <= self.offset && compressed <= self.offset - pos,
            "ZIP 条目数据越界。"
        );
        let mut input = (&mut self.file).take(compressed);
        let (sha, actual) = if method == 8 {
            let mut decoder = DeflateDecoder::new(input);
            let result = transfer(&mut decoder, out, size, cancel)?;
            ensure!(decoder.total_in() == compressed, "ZIP 压缩数据长度无效。");
            result
        } else {
            transfer(&mut input, out, size, cancel)?
        };
        ensure!(crc == actual, "ZIP 条目 CRC32 校验失败。");
        Ok(sha)
    }
}

pub(super) struct Writer<'a> {
    target: &'a mut File,
    central: File,
    count: u64,
}

impl<'a> Writer<'a> {
    pub fn new(
        target: &'a mut File,
        existing: Option<&mut Reader>,
        cancel: &AtomicBool,
    ) -> Result<Self> {
        let mut central = tempfile::tempfile()?;
        let mut count = 0;
        if let Some(old) = existing {
            old.file.rewind()?;
            stream(
                &mut (&mut old.file).take(old.offset),
                target,
                old.offset,
                cancel,
                None,
            )?;
            stream(
                &mut (&mut old.file).take(old.length),
                &mut central,
                old.length,
                cancel,
                None,
            )?;
            count = old.count;
        }
        Ok(Self {
            target,
            central,
            count,
        })
    }

    pub fn add(
        &mut self,
        name: &str,
        input: &mut impl Read,
        size: u64,
        ms: i64,
        cancel: &AtomicBool,
    ) -> Result<(String, u32)> {
        ensure!(
            size <= MAX_ENTRY
                && self.count < MAX_FILES
                && !name.is_empty()
                && name.len() <= u16::MAX as usize,
            "ZIP 条目数量、大小或名称超限。"
        );
        let offset = self.target.stream_position()?;
        let dt = dos_clock(
            Utc.timestamp_millis_opt(ms)
                .single()
                .unwrap_or_else(Utc::now),
            true,
        );
        let date = ((dt.year().clamp(1980, 2107) - 1980) as u16) << 9
            | (dt.month() as u16) << 5
            | dt.day() as u16;
        let time = (dt.hour() as u16) << 11 | (dt.minute() as u16) << 5 | (dt.second() / 2) as u16;
        let wide = size >= U32MAX - (1 << 24);
        let large_offset = offset >= U32MAX;
        let version: u16 = if wide || large_offset { 45 } else { 20 };
        let local_extra: u16 = if wide { 20 } else { 0 };
        let mut common = Vec::with_capacity(24);
        for v in [version, 0x0800, 8, time, date] {
            common.extend(v.to_le_bytes());
        }
        let data = offset + 30 + name.len() as u64 + local_extra as u64;
        self.target.seek(SeekFrom::Start(data))?;
        let mut stream = DeflateEncoder::new(&mut *self.target, Compression::fast());
        let (sha, crc) = transfer(input, &mut stream, size, cancel)?;
        stream.finish()?;
        let end = self.target.stream_position()?;
        let packed = end - data;
        ensure!(wide || packed < U32MAX, "压缩数据需要 ZIP64。");
        common.extend(crc.to_le_bytes());
        for v in [packed, size] {
            common.extend((if wide { u32::MAX } else { v as u32 }).to_le_bytes());
        }
        common.extend((name.len() as u16).to_le_bytes());
        let mut extra = Vec::with_capacity(28);
        if wide {
            extra.extend(1u16.to_le_bytes());
            extra.extend(16u16.to_le_bytes());
            extra.extend(size.to_le_bytes());
            extra.extend(packed.to_le_bytes());
        }
        self.target.seek(SeekFrom::Start(offset))?;
        self.target.write_all(&0x04034b50u32.to_le_bytes())?;
        self.target.write_all(&common)?;
        self.target.write_all(&local_extra.to_le_bytes())?;
        self.target.write_all(name.as_bytes())?;
        self.target.write_all(&extra)?;
        self.target.seek(SeekFrom::Start(end))?;
        if large_offset {
            if !wide {
                extra.extend([1, 0, 8, 0]);
            } else {
                extra[2] = 24;
            }
            extra.extend(offset.to_le_bytes());
        }
        self.central.write_all(&0x02014b50u32.to_le_bytes())?;
        self.central.write_all(&version.to_le_bytes())?;
        self.central.write_all(&common)?;
        self.central
            .write_all(&(extra.len() as u16).to_le_bytes())?;
        self.central.write_all(&[0; 10])?;
        self.central
            .write_all(&(offset.min(U32MAX) as u32).to_le_bytes())?;
        self.central.write_all(name.as_bytes())?;
        self.central.write_all(&extra)?;
        self.count += 1;
        Ok((sha, crc))
    }

    pub fn finish(mut self, cancel: &AtomicBool) -> Result<()> {
        let offset = self.target.stream_position()?;
        let size = self.central.stream_position()?;
        self.central.rewind()?;
        stream(&mut self.central, self.target, size, cancel, None)?;
        if self.count >= U16MAX || offset >= U32MAX || size >= U32MAX {
            let pos = self.target.stream_position()?;
            self.target.write_all(&0x06064b50u32.to_le_bytes())?;
            self.target.write_all(&44u64.to_le_bytes())?;
            self.target.write_all(&[45, 0, 45, 0])?;
            self.target.write_all(&[0; 8])?;
            for field in [self.count, self.count, size, offset] {
                self.target.write_all(&field.to_le_bytes())?;
            }
            self.target.write_all(&0x07064b50u32.to_le_bytes())?;
            self.target.write_all(&[0; 4])?;
            self.target.write_all(&pos.to_le_bytes())?;
            self.target.write_all(&1u32.to_le_bytes())?;
        }
        self.target.write_all(&0x06054b50u32.to_le_bytes())?;
        self.target.write_all(&[0; 4])?;
        let count = self.count.min(U16MAX) as u16;
        self.target.write_all(&count.to_le_bytes().repeat(2))?;
        self.target
            .write_all(&(size.min(U32MAX) as u32).to_le_bytes())?;
        self.target
            .write_all(&(offset.min(U32MAX) as u32).to_le_bytes())?;
        self.target.write_all(&[0; 2])?;
        self.target.sync_all()?;
        Ok(())
    }
}

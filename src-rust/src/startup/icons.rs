//! Only read icon resources from local executables. Shell substitutions never enter the cache.
use base64::{engine::general_purpose::STANDARD, Engine};
use once_cell::sync::Lazy;
use std::{
    collections::VecDeque,
    fs::{self, OpenOptions},
    io::{Read, Write},
    mem::{size_of, zeroed},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::Mutex,
    time::SystemTime,
};
use tempfile::NamedTempFile;
use windows_sys::Win32::{
    Foundation::GENERIC_READ,
    Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    },
    Storage::FileSystem::{
        GetDriveTypeW, GetFileAttributesW, GetFileInformationByHandle,
        GetVolumeNameForVolumeMountPointW, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_WRITE_ATTRIBUTES, INVALID_FILE_ATTRIBUTES,
    },
    System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
    UI::{
        Shell::{ExtractIconExW, SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON},
        WindowsAndMessaging::{DestroyIcon, DrawIconEx, DI_NORMAL, HICON},
    },
};

use super::{digest, model::valid_filename, valid_id};

const PIXELS: u32 = 32;
const RGBA_SIZE: usize = (PIXELS * PIXELS * 4) as usize;
const MAX_PNG: u64 = 16 * 1024;
const MAX_MEMORY: usize = 256;
const MAX_DISK: usize = 512;
const DRIVE_FIXED: u32 = 3;

fn wide(path: &str) -> Vec<u16> {
    path.encode_utf16().chain([0]).collect()
}

pub(super) fn local_path(path: &str) -> bool {
    if !matches!(
        path.as_bytes(),
        [b'a'..=b'z' | b'A'..=b'Z', b':', b'\\', ..]
    ) {
        return false;
    }
    let root = wide(&path[..3]);
    let mut volume = [0u16; 64];
    // SAFETY: both paths are NUL-terminated, and the volume length is in UTF-16 units.
    unsafe {
        if GetDriveTypeW(root.as_ptr()) != DRIVE_FIXED
            || GetVolumeNameForVolumeMountPointW(
                root.as_ptr(),
                volume.as_mut_ptr(),
                volume.len() as u32,
            ) == 0
        {
            return false;
        }
    }
    // GetFileAttributesW handles registered WindowsApps roots even where directory listing
    // is denied. Check every component before descending through it.
    let mut current = path[..3].to_owned();
    let mut parts = path[3..].split('\\').peekable();
    while let Some(part) = parts.next() {
        if !valid_filename(part) {
            return false;
        }
        current.push_str(part);
        let attrs = unsafe { GetFileAttributesW(wide(&current).as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES
            || attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || (attrs & FILE_ATTRIBUTE_DIRECTORY != 0) != parts.peek().is_some()
        {
            return false;
        }
        current.push('\\');
    }
    true
}

fn fingerprint(path: &str) -> Option<String> {
    if !Path::new(path).extension()?.eq_ignore_ascii_case("exe") || !local_path(path) {
        return None;
    }
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as isize, &mut info) } == 0
        || info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0
    {
        return None;
    }
    let fields = [
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
        info.nFileSizeHigh,
        info.nFileSizeLow,
        info.ftCreationTime.dwHighDateTime,
        info.ftCreationTime.dwLowDateTime,
        info.ftLastWriteTime.dwHighDateTime,
        info.ftLastWriteTime.dwLowDateTime,
    ];
    Some(digest(format!("{path}\0{fields:?}").as_bytes()))
}

fn rgba(icon: HICON) -> Option<[u8; RGBA_SIZE]> {
    // Draw on two mattes, then undo premultiplication. This works for both old masked
    // icons (which have no alpha channel) and modern semitransparent icons.
    // SAFETY: the selected top-down 32-bit DIB has RGBA_SIZE bytes; GDI is flushed
    // before reading it and the previous bitmap is restored before deletion.
    unsafe {
        let dc = CreateCompatibleDC(0);
        if dc == 0 {
            return None;
        }
        let mut info: BITMAPINFO = zeroed();
        info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = PIXELS as i32;
        info.bmiHeader.biHeight = -(PIXELS as i32);
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        let mut raw = null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut raw, 0, 0);
        if bitmap == 0 {
            DeleteDC(dc);
            return None;
        }
        let old = SelectObject(dc, bitmap);
        let draw = |matte| {
            if old == 0 || raw.is_null() {
                return None;
            }
            let bits = raw.cast::<u8>();
            bits.write_bytes(matte, RGBA_SIZE);
            if DrawIconEx(
                dc,
                0,
                0,
                icon,
                PIXELS as i32,
                PIXELS as i32,
                0,
                0,
                DI_NORMAL,
            ) == 0
                || GdiFlush() == 0
            {
                return None;
            }
            let mut pixels = [0u8; RGBA_SIZE];
            bits.copy_to_nonoverlapping(pixels.as_mut_ptr(), RGBA_SIZE);
            Some(pixels)
        };
        let black = draw(0);
        let white = draw(255);
        if old != 0 {
            SelectObject(dc, old);
        }
        DeleteObject(bitmap);
        DeleteDC(dc);
        let (mut output, white) = (black?, white?);
        for (bgra, white) in output.chunks_exact_mut(4).zip(white.chunks_exact(4)) {
            let alpha = 255 - white[1].saturating_sub(bgra[1]);
            bgra.swap(0, 2);
            bgra[3] = alpha;
            for channel in &mut bgra[..3] {
                *channel = if alpha == 0 {
                    0
                } else {
                    ((u32::from(*channel) * 255 + u32::from(alpha) / 2) / u32::from(alpha)).min(255)
                        as u8
                };
            }
        }
        output
            .chunks_exact(4)
            .any(|pixel| pixel[3] > 0)
            .then_some(output)
    }
}

fn extract(path: &str, shell: bool) -> Option<Vec<u8>> {
    let name = wide(path);
    let mut large = 0;
    let mut small = 0;
    // SAFETY: all output structures are initialized. Both APIs return owned HICONs,
    // released here after rendering, including the unused small icon.
    let image = unsafe {
        let ok = if shell {
            let initialized = CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) >= 0;
            let mut info: SHFILEINFOW = zeroed();
            let result = SHGetFileInfoW(
                name.as_ptr(),
                0,
                &mut info,
                size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON,
            );
            large = info.hIcon;
            if initialized {
                CoUninitialize();
            }
            result != 0
        } else {
            let count = ExtractIconExW(name.as_ptr(), 0, &mut large, &mut small, 1);
            count > 0 && count != u32::MAX
        };
        let icon = if large != 0 { large } else { small };
        let image = if ok && icon != 0 { rgba(icon) } else { None };
        if large != 0 {
            DestroyIcon(large);
        }
        if small != 0 && small != large {
            DestroyIcon(small);
        }
        image?
    };
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, PIXELS, PIXELS);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header().ok()?.write_image_data(&image).ok()?;
    (bytes.len() as u64 <= MAX_PNG).then_some(bytes)
}

fn disk_read(path: &Path) -> Option<Vec<u8>> {
    let file = OpenOptions::new()
        .access_mode(GENERIC_READ | FILE_WRITE_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file()
        || info.len() > MAX_PNG
        || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return None;
    }
    let mut bytes = Vec::new();
    (&file).take(MAX_PNG + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != info.len() {
        return None;
    }
    let mut decoder = png::Decoder::new(&bytes[..]);
    decoder.set_limits(png::Limits { bytes: 64 * 1024 });
    let mut reader = decoder.read_info().ok()?;
    let header = reader.info();
    if (header.width, header.height) != (PIXELS, PIXELS)
        || header.animation_control.is_some()
        || header.color_type != png::ColorType::Rgba
        || header.bit_depth != png::BitDepth::Eight
    {
        return None;
    }
    reader.next_frame(&mut [0; RGBA_SIZE]).ok()?;
    let _ = file.set_modified(SystemTime::now());
    Some(bytes)
}

fn prune(directory: &Path) -> std::io::Result<()> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(directory)?.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Ok(info) = entry.metadata() else { continue };
        if !info.is_file() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            continue;
        }
        let Ok(date) = info.modified() else { continue };
        if name.strip_suffix(".png").is_some_and(valid_id) {
            entries.push((date, entry.path()));
        } else if name
            .strip_suffix(".tmp")
            .is_some_and(|stem| uuid::Uuid::parse_str(stem).is_ok())
            && date.elapsed().is_ok_and(|age| age.as_secs() > 86400)
        {
            let _ = fs::remove_file(entry.path());
        }
    }
    entries.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in entries.into_iter().skip(MAX_DISK) {
        let _ = fs::remove_file(path);
    }
    Ok(())
}

pub(super) struct Cache {
    directory: PathBuf,
    memory: VecDeque<(String, String)>,
    writes: usize,
}

impl Cache {
    pub(super) fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            memory: VecDeque::new(),
            writes: 0,
        }
    }

    fn disk_path(&self, key: &str) -> Option<PathBuf> {
        fs::create_dir_all(&self.directory).ok()?;
        let metadata = fs::symlink_metadata(&self.directory).ok()?;
        if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
        Some(self.directory.join(format!("{key}.png")))
    }

    fn store(&mut self, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
        let mut temp = NamedTempFile::new_in(&self.directory)?;
        temp.write_all(bytes)?;
        temp.persist(path)?;
        if self.writes % 16 == 0 {
            let _ = prune(&self.directory);
        }
        self.writes = self.writes.wrapping_add(1);
        Ok(())
    }

    fn load(&mut self, path: &str, allow_shell: bool) -> Option<String> {
        let path = path.replace('/', "\\");
        let key = fingerprint(&path)?;
        if let Some(index) = self.memory.iter().position(|(k, _)| *k == key) {
            let entry = self.memory.remove(index)?;
            let url = entry.1.clone();
            self.memory.push_back(entry);
            return Some(url);
        }
        let disk = self.disk_path(&key);
        let bytes = if let Some(png) = disk.as_deref().and_then(disk_read) {
            png
        } else if let Some(png) = extract(&path, false) {
            // Installers can replace the program while its resources are being read.
            if fingerprint(&path)? != key {
                return None;
            }
            if let Some(location) = disk {
                let _ = self.store(&location, &png);
            }
            png
        } else {
            if !allow_shell || fingerprint(&path)? != key {
                return None;
            }
            let bytes = extract(&path, true)?;
            return (fingerprint(&path)? == key).then(|| data_url(&bytes));
        };
        let url = data_url(&bytes);
        if self.memory.len() == MAX_MEMORY {
            self.memory.pop_front();
        }
        self.memory.push_back((key, url.clone()));
        Some(url)
    }

    pub(super) fn get(
        &mut self,
        application: Option<&str>,
        target: Option<&str>,
    ) -> Option<String> {
        application
            .and_then(|path| self.load(path, false))
            .or_else(|| target.and_then(|path| self.load(path, true)))
    }
}

fn data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(bytes))
}

pub(super) fn get(application: Option<&str>, target: Option<&str>) -> Option<String> {
    static CACHE: Lazy<Mutex<Cache>> =
        Lazy::new(|| Mutex::new(Cache::new(crate::data_dir().join("startup-icon-cache-v1"))));
    CACHE.lock().ok()?.get(application, target)
}

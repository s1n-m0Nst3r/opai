use std::{
    ffi::OsString,
    fs::{self, File, Metadata},
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

use anyhow::{bail, ensure, Context, Result};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use tempfile::{Builder, NamedTempFile};
use uuid::Uuid;

use super::{
    build,
    preferences::{Configuration, Kind},
    Job, Phase,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Preview {
    pub id: String,
    kind: Kind,
    source: PathBuf,
    destination: PathBuf,
    files: u64,
    directories: usize,
    links: usize,
    bytes: u64,
    replaces_existing: bool,
    pub command: String,
}

struct FileEntry {
    source: PathBuf,
    relative: PathBuf,
    size: u64,
    modified: SystemTime,
}

#[derive(Serialize)]
struct Link {
    #[serde(skip)]
    source: PathBuf,
    from: PathBuf,
    to: PathBuf,
}

#[derive(Default)]
struct Entries {
    files: Vec<FileEntry>,
    directories: Vec<PathBuf>,
    links: Vec<Link>,
}

pub(super) struct Plan {
    pub preview: Preview,
    project: PathBuf,
    configuration: Configuration,
    entries: Entries,
}

// Rust returns verbatim paths on Windows, while cmd.exe and Maven expect drive or UNC paths.
pub(super) fn resolve(path: &Path) -> io::Result<PathBuf> {
    let canonical = fs::canonicalize(path)?;
    #[cfg(windows)]
    if let Some(text) = canonical.to_str() {
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{unc}")));
        }
        if let Some(local) = text.strip_prefix(r"\\?\") {
            if local.as_bytes().get(1) == Some(&b':') {
                return Ok(PathBuf::from(local));
            }
        }
    }
    Ok(canonical)
}

fn metadata(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn link(info: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        info.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    info.is_symlink()
}

fn destination_path(path: &Path) -> Result<PathBuf> {
    let mut missing: Vec<OsString> = Vec::new();
    let mut ancestor = path;
    while metadata(ancestor)?.is_none() {
        missing.push(
            ancestor
                .file_name()
                .context("目标盘符或网络目录不存在。")?
                .to_owned(),
        );
        ancestor = ancestor.parent().context("目标盘符或网络目录不存在。")?;
    }
    let mut destination = resolve(ancestor)?;
    for component in missing.into_iter().rev() {
        destination.push(component);
    }
    Ok(destination)
}

fn ordinary_directory(path: &Path) -> Result<bool> {
    let Some(info) = metadata(path)? else {
        return Ok(false);
    };
    ensure!(
        info.is_dir() && !link(&info),
        "目标依赖路径已存在，且不是普通目录。请选择其他目标目录。"
    );
    Ok(true)
}

// Replace generated files atomically. An existing link in a copied directory must
// never redirect the write outside the staging tree.
pub(super) fn write_support(path: &Path, content: &[u8]) -> Result<()> {
    let mut temp = NamedTempFile::new_in(path.parent().context("无效的校验文件路径。")?)?;
    temp.write_all(content)?;
    temp.flush()?;
    temp.persist(path)
        .with_context(|| format!("无法保存校验文件 {}", path.display()))?;
    Ok(())
}

fn require_directory(path: &Path, label: &str) -> Result<PathBuf> {
    ensure!(
        path.is_dir(),
        "{label}不存在或无法读取，请检查 {}",
        path.display()
    );
    Ok(resolve(path)?)
}

fn overlaps(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

#[cfg(windows)]
pub(super) fn create_link(target: &Path, from: &Path) -> io::Result<()> {
    junction::create(target, from)
}

#[cfg(not(windows))]
pub(super) fn create_link(target: &Path, from: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, from)
}

impl Entries {
    fn create_directories(&self, root: &Path, job: &Job<'_>) -> Result<()> {
        for directory in &self.directories {
            job.check()?;
            fs::create_dir(root.join(directory))?;
        }
        Ok(())
    }

    // Node resolves imports relative to each package's real path. A junction from
    // workspace/node_modules to .opai-copy-* would miss hoisted siblings and could
    // accidentally satisfy imports from the old destination's node_modules.
    fn prepare_node_modules(&self, stage: &Path, workspace: &Path, job: &Job<'_>) -> Result<()> {
        let modules = workspace.join("node_modules");
        fs::create_dir(&modules)?;
        self.create_directories(&modules, job)?;
        let mut hard_links = true;
        for entry in &self.files {
            job.check()?;
            let from = stage.join(&entry.relative);
            let to = modules.join(&entry.relative);
            if hard_links && fs::hard_link(&from, &to).is_ok() {
                continue;
            }
            // TEMP and the export may be on different volumes.
            hard_links = false;
            fs::copy(&from, &to)
                .with_context(|| format!("无法准备离线验证文件 {}", from.display()))?;
        }
        for item in &self.links {
            job.check()?;
            create_link(&modules.join(&item.to), &modules.join(&item.from))?;
        }
        Ok(())
    }

    fn collect(
        &mut self,
        source: &Path,
        destination: &Path,
        relative: &Path,
        ancestors: &mut Vec<PathBuf>,
        job: &mut Job<'_>,
    ) -> Result<()> {
        let directory = ancestors.last().context("依赖目录无效。")?.clone();
        for entry in fs::read_dir(&directory)
            .with_context(|| format!("无法读取目录 {}", directory.display()))?
        {
            job.check()?;
            let entry = entry?;
            let path = entry.path();
            let relative_path = relative.join(entry.file_name());
            let info = fs::symlink_metadata(&path)?;
            let (actual, info) = if link(&info) {
                let actual = resolve(&path)
                    .with_context(|| format!("依赖目录中存在失效链接 {}", path.display()))?;
                let info = fs::metadata(&actual)?;
                if info.is_dir() && actual.starts_with(source) {
                    self.links.push(Link {
                        source: path,
                        from: relative_path,
                        to: actual.strip_prefix(source)?.to_path_buf(),
                    });
                    job.progress.links += 1;
                    continue;
                }
                ensure!(
                    !overlaps(&actual, destination),
                    "外部链接与目标依赖目录相互包含，请检查 {}",
                    path.display()
                );
                (actual, info)
            } else {
                (path, info)
            };
            if info.is_dir() {
                ensure!(
                    !ancestors.contains(&actual),
                    "目录链接形成循环，请检查 {}",
                    actual.display()
                );
                self.directories.push(relative_path.clone());
                ancestors.push(actual);
                self.collect(source, destination, &relative_path, ancestors, job)?;
                ancestors.pop();
            } else if info.is_file() {
                job.progress.files += 1;
                job.progress.bytes += info.len();
                job.progress.current_file = relative_path.to_string_lossy().into_owned();
                self.files.push(FileEntry {
                    source: actual,
                    relative: relative_path,
                    size: info.len(),
                    modified: info.modified()?,
                });
                job.publish(false);
            } else {
                bail!("无法复制特殊文件 {}", actual.display());
            }
        }
        Ok(())
    }

    fn stage(&self, source: &Path, stage: &Path, job: &mut Job<'_>) -> Result<()> {
        self.create_directories(stage, job)?;
        for entry in &self.files {
            job.check()?;
            let before = fs::symlink_metadata(&entry.source)?;
            ensure!(
                before.is_file()
                    && !link(&before)
                    && before.len() == entry.size
                    && before.modified()? == entry.modified,
                "源文件已变化，请重新检查 {}",
                entry.source.display()
            );
            let target = stage.join(&entry.relative);
            let bytes = fs::copy(&entry.source, &target)
                .with_context(|| format!("复制文件失败，请检查 {}", entry.source.display()))?;
            let after = fs::symlink_metadata(&entry.source)?;
            ensure!(
                bytes == entry.size
                    && after.len() == entry.size
                    && after.modified()? == entry.modified
                    && !link(&after),
                "文件在复制期间发生变化，请检查 {}",
                entry.source.display()
            );
            job.progress.copied_files += 1;
            job.progress.copied_bytes += bytes;
            job.progress.current_file = entry.relative.to_string_lossy().into_owned();
            job.publish(false);
        }
        for item in &self.links {
            job.check()?;
            ensure!(
                resolve(&item.source)? == source.join(&item.to),
                "依赖链接已变化，请重新检查 {}",
                item.source.display()
            );
            create_link(&stage.join(&item.to), &stage.join(&item.from))?;
        }
        Ok(())
    }

    fn relocate_links(&self, stage: &Path, destination: &Path, job: &Job<'_>) -> Result<()> {
        if self.links.is_empty() {
            return Ok(());
        }
        for item in &self.links {
            job.check()?;
            let from = stage.join(&item.from);
            ensure!(
                link(&fs::symlink_metadata(&from)?) && resolve(&from)? == stage.join(&item.to),
                "构建过程中改变了依赖链接 {}",
                item.from.display()
            );
            #[cfg(windows)]
            fs::remove_dir(&from)?;
            #[cfg(not(windows))]
            fs::remove_file(&from)?;
            create_link(&destination.join(&item.to), &from)?;
        }
        let support = stage.join(".opai");
        write_support(
            &support.join("links.json"),
            &serde_json::to_vec_pretty(&self.links)?,
        )?;
        write_support(
            &support.join("restore-links.cjs"),
            include_bytes!("restore-links.cjs"),
        )?;
        Ok(())
    }
}

impl Plan {
    pub fn analyze(configuration: Configuration, job: &mut Job<'_>) -> Result<Self> {
        job.progress.configuration_id = configuration.id.clone();
        let project = require_directory(&configuration.project_directory, "项目目录")?;
        let (marker, output) = match configuration.kind {
            Kind::Frontend => ("package.json", "node_modules"),
            Kind::Maven => ("pom.xml", "repository"),
        };
        ensure!(project.join(marker).is_file(), "项目目录中没有 {marker}。");
        if configuration.kind == Kind::Frontend {
            let manifest: Value = serde_json::from_reader(File::open(project.join(marker))?)
                .context("package.json 不是有效的 JSON 文件。")?;
            ensure!(
                manifest["scripts"][configuration.build_script.as_str()].is_string(),
                "package.json 中没有 {} 构建脚本。",
                configuration.build_script
            );
        }
        ensure!(
            configuration.compiler_executable.is_file(),
            "构建工具不存在，请检查 npm 或 Maven 的路径。"
        );
        let source = match configuration.kind {
            Kind::Frontend => require_directory(
                &project.join("node_modules"),
                "node_modules（请先在联网环境安装依赖）",
            )?,
            Kind::Maven => {
                require_directory(&configuration.repository_directory, "Maven 本地仓库")?
            }
        };
        let requested = configuration.target_directory.join(output);
        let replaces_existing = ordinary_directory(&requested)?;
        let destination = destination_path(&requested)?;
        ensure!(
            !overlaps(&source, &destination) && !project.starts_with(&destination),
            "源依赖目录与目标依赖目录不能相同或相互包含。"
        );
        job.progress.destination = destination.clone();
        let mut entries = Entries::default();
        entries.collect(
            &source,
            &destination,
            Path::new(""),
            &mut vec![source.clone()],
            job,
        )?;
        ensure!(
            !entries.files.is_empty(),
            "依赖目录为空，没有可复制的文件。"
        );
        let preview = Preview {
            id: Uuid::new_v4().to_string(),
            kind: configuration.kind,
            source,
            destination,
            files: job.progress.files,
            directories: entries.directories.len(),
            links: entries.links.len(),
            bytes: job.progress.bytes,
            replaces_existing,
            command: configuration.description(None),
        };
        Ok(Self {
            preview,
            project,
            configuration,
            entries,
        })
    }

    fn check_paths(&self) -> Result<()> {
        let source = match self.configuration.kind {
            Kind::Frontend => self.project.join("node_modules"),
            Kind::Maven => self.configuration.repository_directory.clone(),
        };
        let requested = self.configuration.target_directory.join(
            self.preview
                .destination
                .file_name()
                .context("无效的目标目录。")?,
        );
        ensure!(
            resolve(&self.configuration.project_directory)? == self.project
                && resolve(&source)? == self.preview.source
                && destination_path(&requested)? == self.preview.destination,
            "源目录或目标目录的链接已变化，请重新检查。"
        );
        ensure!(
            ordinary_directory(&requested)? == self.preview.replaces_existing,
            "目标依赖目录已变化，请重新检查后再复制。"
        );
        Ok(())
    }

    pub fn copy(self, job: &mut Job<'_>) -> Result<()> {
        self.check_paths()?;
        let destination = &self.preview.destination;
        let parent = destination.parent().context("目标父目录无效。")?;
        fs::create_dir_all(parent)?;
        let stage = Builder::new().prefix(".opai-copy-").tempdir_in(parent)?;
        let stage_path = resolve(stage.path())?;
        ensure!(
            stage_path.parent() == Some(parent),
            "目标目录的链接已变化，请重新检查。"
        );
        self.entries.stage(&self.preview.source, &stage_path, job)?;

        // Neither the original project nor the target is a parent of the build workspace.
        job.check()?;
        job.progress.phase = Phase::Validating;
        job.progress.current_file = "准备临时项目副本".into();
        job.publish(true);
        let workspace = Builder::new().prefix(".opai-build-").tempdir()?;
        let workspace_path = resolve(workspace.path())?;
        build::prepare_workspace(
            &self.project,
            &workspace_path,
            &[
                &stage_path,
                &workspace_path,
                &self.preview.source,
                destination,
            ],
            job,
        )?;
        let support = stage_path.join(".opai");
        if !ordinary_directory(&support)? {
            fs::create_dir(&support)?;
        }
        if self.configuration.kind == Kind::Frontend {
            self.entries
                .prepare_node_modules(&stage_path, &workspace_path, job)?;
        }
        job.check()?;
        job.progress.current_file = self.preview.command.clone();
        job.publish(true);
        build::verify(&self.configuration, &workspace_path, &stage_path, job)?;
        job.check()?;
        workspace.close().context("无法清理临时项目目录。")?;
        ensure!(
            ordinary_directory(&stage_path)?
                && ordinary_directory(&support)?
                && resolve(&stage_path)? == stage_path,
            "构建过程中改变了暂存目录。"
        );
        self.entries.relocate_links(&stage_path, destination, job)?;
        let final_command = self.configuration.description(Some(destination));
        let mut receipt = json!({
            "verifiedAt": Utc::now().to_rfc3339(),
            "project": self.configuration.project_directory,
            "kind": self.configuration.kind,
            "compiler": self.configuration.compiler_executable,
            "command": final_command,
            "platform": "win32",
            "architecture": if cfg!(target_arch = "x86") { "ia32" } else { "x64" }
        });
        if self.configuration.kind == Kind::Maven {
            receipt["repositoryScope"] = json!("entire-local-repository");
        }
        write_support(
            &support.join("verification.json"),
            &serde_json::to_vec_pretty(&receipt)?,
        )?;
        self.check_paths()?;
        job.begin_commit()?;
        if self.preview.replaces_existing {
            let backup = parent.join(format!(
                ".opai-backup-{}-{}-{}",
                destination
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy(),
                Utc::now().timestamp_millis(),
                &Uuid::new_v4().simple().to_string()[..8]
            ));
            fs::rename(destination, &backup).context("无法备份旧依赖，请检查文件占用或权限。")?;
            job.progress.backup_directory = Some(backup);
        }
        if let Err(error) = fs::rename(&stage_path, destination) {
            if let Some(backup) = &job.progress.backup_directory {
                if fs::rename(backup, destination).is_err() {
                    bail!("无法提交依赖，原依赖保存在 {}。{error}", backup.display());
                }
                job.progress.backup_directory = None;
            }
            return Err(error).context("无法提交已验证的依赖。");
        }
        let _ = stage.into_path();
        job.progress.command = final_command;
        Ok(())
    }
}

use std::{
    env, fs,
    io::{self, Read},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, SyncSender},
    thread,
    time::Duration,
};

use anyhow::{ensure, Context, Result};
use regex::Regex;

use super::{
    copy::{resolve, write_support},
    preferences::{offline_settings, Configuration, Kind},
    Job,
};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const LOG_LIMIT: usize = 60_000;

pub(super) fn prepare_workspace(
    project: &Path,
    workspace: &Path,
    excluded: &[&Path],
    job: &Job<'_>,
) -> Result<()> {
    fn copy_project(
        source: &Path,
        output: &Path,
        excluded: &[&Path],
        ancestors: &mut Vec<PathBuf>,
        job: &Job<'_>,
    ) -> Result<()> {
        job.check()?;
        let path =
            resolve(source).with_context(|| format!("无法读取项目文件 {}", source.display()))?;
        if excluded.iter().any(|root| path.starts_with(root)) {
            return Ok(());
        }
        if path.is_file() {
            fs::copy(&path, output)
                .with_context(|| format!("无法复制项目文件 {}", path.display()))?;
            return Ok(());
        }
        ensure!(path.is_dir(), "无法复制项目特殊文件 {}", path.display());
        ensure!(
            !ancestors.contains(&path),
            "项目包含循环目录链接 {}",
            path.display()
        );
        fs::create_dir_all(output)?;
        let entries = fs::read_dir(&path)?;
        ancestors.push(path);
        for item in entries {
            let item = item?;
            let raw_name = item.file_name();
            let name = raw_name.to_string_lossy();
            if matches!(name.as_ref(), ".git" | "node_modules" | "dist" | "target")
                || name.starts_with(".opai-copy-")
                || name.starts_with(".opai-backup-")
                || name.starts_with(".opai-build-")
            {
                continue;
            }
            copy_project(
                &item.path(),
                &output.join(raw_name),
                excluded,
                ancestors,
                job,
            )?;
        }
        ancestors.pop();
        Ok(())
    }
    copy_project(project, workspace, excluded, &mut Vec::new(), job)
}

fn system_program(name: &str) -> PathBuf {
    PathBuf::from(env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
        .join("System32")
        .join(name)
}

fn check_maven_config(workspace: &Path) -> Result<()> {
    let options = match fs::read_to_string(workspace.join(".mvn/maven.config")) {
        Ok(options) => options,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let overrides =
        Regex::new(r"maven\.repo\.local|(?:^|\s)(?:-s|--settings|-fn|--fail-never)(?:\s|=|$)")?;
    ensure!(
        !overrides.is_match(&options),
        ".mvn/maven.config 覆盖仓库、设置文件或失败状态，无法验证离线仓库。"
    );
    Ok(())
}

fn build_command(config: &Configuration, workspace: &Path, stage: &Path) -> Result<Command> {
    let executable = resolve(&config.compiler_executable)?;
    ensure!(executable.is_file(), "构建工具不是可执行文件。");
    let mut command = Command::new(system_program("cmd.exe"));
    command
        .current_dir(workspace)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_remove("MAVEN_ARGS")
        .env_remove("ELECTRON_RUN_AS_NODE")
        .env_remove("NODE_PATH")
        .env("npm_config_offline", "true")
        .env("npm_config_audit", "false")
        .env("npm_config_fund", "false")
        .env("npm_config_cache", workspace.join(".opai-npm-cache"))
        .env("OPAI_BUILD_EXECUTABLE", executable)
        .env("OPAI_BUILD_SCRIPT", &config.build_script)
        .env("OPAI_BUILD_REPOSITORY", stage)
        .args(["/d", "/v:off", "/s", "/c"]);
    // Use a fixed command line for the Windows npm.cmd and mvn.cmd launchers. Keep paths
    // in quoted, single-expansion environment variables, including spaces and ampersands.
    if config.kind == Kind::Frontend {
        command.raw_arg(r#"""%OPAI_BUILD_EXECUTABLE%" --offline run "%OPAI_BUILD_SCRIPT%"""#);
    } else {
        check_maven_config(workspace)?;
        let settings = if config.maven_settings.as_os_str().is_empty() {
            String::new()
        } else {
            fs::read_to_string(&config.maven_settings).context("无法读取 Maven 设置文件。")?
        };
        let settings_path = stage.join(".opai/settings-offline.xml");
        write_support(&settings_path, offline_settings(&settings)?.as_bytes())?;
        command.env("OPAI_BUILD_SETTINGS", settings_path)
            .raw_arg(r#"""%OPAI_BUILD_EXECUTABLE%" -B -o -s "%OPAI_BUILD_SETTINGS%" "-Dmaven.repo.local=%OPAI_BUILD_REPOSITORY%" install""#);
    }
    Ok(command)
}

fn consume(mut stream: impl Read + Send + 'static, sender: SyncSender<String>) {
    thread::spawn(move || {
        let mut bytes = [0; 8192];
        let mut decoder = encoding_rs::UTF_8.new_decoder();
        loop {
            let size = match stream.read(&mut bytes) {
                Ok(size) => size,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            let mut chunk = String::with_capacity(size * 3 + 8);
            let _ = decoder.decode_to_string(&bytes[..size], &mut chunk, size == 0);
            if sender.send(chunk).is_err() || size == 0 {
                break;
            }
        }
    });
}

fn append_log(job: &mut Job<'_>, chunk: &str) {
    let log = &mut job.progress.log;
    log.push_str(chunk);
    if log.len() > LOG_LIMIT {
        let mut offset = log.len() - LOG_LIMIT;
        while !log.is_char_boundary(offset) {
            offset += 1;
        }
        log.drain(..offset);
    }
}

fn stop_build(child: &mut Child) {
    let killed = Command::new(system_program("taskkill.exe"))
        .creation_flags(CREATE_NO_WINDOW)
        .args(["/PID", &child.id().to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if !matches!(killed, Ok(status) if status.success()) {
        let _ = child.kill();
    }
    let _ = child.wait();
}

pub(super) fn verify(
    config: &Configuration,
    workspace: &Path,
    stage: &Path,
    job: &mut Job<'_>,
) -> Result<()> {
    let mut command = build_command(config, workspace, stage)?;
    job.check()?;
    let mut child = command.spawn().context("无法启动构建工具。")?;
    let (send, receive) = mpsc::sync_channel(16);
    consume(
        child.stdout.take().context("无法读取构建输出。")?,
        send.clone(),
    );
    consume(child.stderr.take().context("无法读取构建错误。")?, send);
    let mut pending_log = false;
    let status = loop {
        if let Err(error) = job.check() {
            stop_build(&mut child);
            return Err(error);
        }
        if let Some(status) = child.try_wait()? {
            break status;
        }
        match receive.recv_timeout(Duration::from_millis(60)) {
            Ok(chunk) => {
                append_log(job, &chunk);
                pending_log = true;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => thread::sleep(Duration::from_millis(30)),
            Err(mpsc::RecvTimeoutError::Timeout) => (),
        }
        if pending_log && job.publish(false) {
            pending_log = false;
        }
    };
    while let Ok(chunk) = receive.recv_timeout(Duration::from_millis(150)) {
        append_log(job, &chunk);
        job.check()?;
    }
    ensure!(
        status.success(),
        "离线构建失败（{status}）。请查看构建输出，补齐缺失依赖后重试。"
    );
    Ok(())
}

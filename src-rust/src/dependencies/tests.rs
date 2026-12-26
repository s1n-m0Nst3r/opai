use super::{copy, preferences, Phase, Service};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

struct Fixture {
    _root: TempDir,
    project: PathBuf,
    target: PathBuf,
    config: Value,
}

impl Fixture {
    fn new() -> Result<Self> {
        let root = tempfile::tempdir()?;
        let project = root.path().join("项目 & source");
        let target = root.path().join("离线 & target");
        let dependency = project.join("node_modules/fixture-dep");
        fs::create_dir_all(&dependency)?;
        fs::write(dependency.join("index.js"), "module.exports = 42")?;
        fs::write(
            project.join("package.json"),
            r#"{"name":"opai-test","version":"1.0.0","scripts":{"build":"node build.cjs"}}"#,
        )?;
        fs::write(
            project.join("build.cjs"),
            r#"
            const assert = require('node:assert/strict')
            assert.equal(process.env.npm_config_offline, 'true')
            assert.equal(require('fixture-dep'), 42)
            require('node:fs').mkdirSync('dist')
            console.log('OFFLINE_BUILD_OK')
        "#,
        )?;
        let config = json!({
            "id": "", "name":"", "kind":"frontend", "projectDirectory":project,
            "targetDirectory":target,"repositoryDirectory":"", "mavenSettings":"",
            "compilerExecutable":std::env::current_exe()?, "buildScript":"build"
        });
        Ok(Self {
            _root: root,
            project,
            target,
            config,
        })
    }

    fn with_npm() -> Result<Self> {
        let mut fixture = Self::new()?;
        let npm = preferences::find_executable("npm.cmd");
        ensure!(npm.is_file(), "需要本机 npm.cmd。");
        fixture.config["compilerExecutable"] = json!(npm);
        Ok(fixture)
    }
}

#[test]
fn configurations_round_trip_and_reject_invalid_scripts() -> Result<()> {
    let fixture = Fixture::new()?;
    let directory = fixture._root.path().join("preferences");
    let first = preferences::handle(&directory, "save", &fixture.config)?;
    let second = preferences::handle(&directory, "save", &fixture.config)?;
    assert_ne!(first[0]["id"], second[1]["id"]);
    assert_eq!(second[1]["name"], "项目 & source");
    let stored: Value = serde_json::from_slice(&fs::read(directory.join("dependency-copy.json"))?)?;
    assert_eq!(stored, second);
    let remaining = preferences::handle(&directory, "remove", &first[0]["id"])?;
    assert_eq!(remaining, json!([second[1]]));
    let mut input = fixture.config.clone();
    input["buildScript"] = json!("build & exit");
    assert!(preferences::handle(&directory, "save", &input).is_err());
    assert!(fixture.project.join("package.json").is_file());
    Ok(())
}

#[test]
fn rejects_overlap_junction_and_stale_previews() -> Result<()> {
    let fixture = Fixture::new()?;
    let service = Service::default();
    let mut input = fixture.config.clone();
    input["targetDirectory"] = json!(fixture.project);
    assert!(service.analyze(&input).is_err());
    input["targetDirectory"] = json!(fixture.project.join("node_modules/nested"));
    assert!(service.analyze(&input).is_err());
    fs::create_dir(&fixture.target)?;
    let original = fixture.project.join("node_modules");
    let destination = fixture.target.join("node_modules");
    copy::create_link(&original, &destination)?;
    assert!(service.analyze(&fixture.config).is_err());
    fs::remove_dir(&destination)?;
    let preview = service.analyze(&fixture.config)?;
    assert_eq!(preview["files"], 1);
    assert!(service.start(&Value::Null).is_err());
    fs::write(
        original.join("fixture-dep/index.js"),
        "module.exports = 'new version'",
    )?;
    let error = service.start(&preview["id"]).unwrap_err();
    assert!(error.to_string().contains("源文件已变化"));
    assert!(service.start(&preview["id"]).is_err());
    assert_eq!(fs::read_dir(fixture.target)?.count(), 0);
    Ok(())
}

#[test]
fn offline_xml_omits_authentication_and_keeps_the_mirror() -> Result<()> {
    let xml = r#"<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
        <servers><server><password>not-exported</password></server></servers>
        <profiles><profile><properties><apiToken>not-exported</apiToken></properties></profile></profiles>
        <mirrors><mirror><id>mirror&amp;one</id><mirrorOf>*</mirrorOf></mirror></mirrors>
        <proxies><proxy><username>not-exported</username></proxy></proxies>
    </settings>"#;
    let result = preferences::offline_settings(xml)?;
    assert!(result.contains("<id>mirror&amp;one</id>"));
    assert!(result.contains("<offline>true</offline>"));
    assert!(!result.contains("not-exported"));
    assert!(!result.contains("<servers>"));
    assert!(preferences::offline_settings("<settings>").is_err());
    Ok(())
}

#[test]
fn repository_settings_ignore_comments_and_expand_home() {
    let home = Path::new(r"C:\Users\开发者");
    let xml = r#"<settings>
        <!-- <localRepository>C:\wrong</localRepository> -->
        <localRepository>${user.home}\缓存 &amp; 仓库</localRepository>
    </settings>"#;
    assert_eq!(
        preferences::repository_from_settings(xml, home),
        Some(home.join("缓存 & 仓库"))
    );
    assert_eq!(
        preferences::repository_from_settings("<localRepository>relative</localRepository>", home),
        None
    );
}

#[test]
fn destination_created_after_preview_is_preserved() -> Result<()> {
    let fixture = Fixture::new()?;
    let service = Service::default();
    let preview = service.analyze(&fixture.config)?;
    let old = fixture.target.join("node_modules");
    fs::create_dir_all(&old)?;
    fs::write(old.join("original"), "keep")?;
    let error = service.start(&preview["id"]).unwrap_err();
    assert!(error.to_string().contains("目标依赖目录已变化"));
    assert_eq!(fs::read_to_string(old.join("original"))?, "keep");
    assert_eq!(fs::read_dir(fixture.target)?.count(), 1);
    Ok(())
}

#[test]
#[ignore = "requires Windows npm.cmd and Node.js"]
fn npm_offline_build_and_junction_relocation() -> Result<()> {
    let mut fixture = Fixture::with_npm()?;
    let launcher = fixture._root.path().join("构建工具 & tools/npm.cmd");
    fs::create_dir_all(launcher.parent().unwrap())?;
    fs::write(&launcher, "@echo off\r\nnpm.cmd %*\r\n")?;
    fixture.config["compilerExecutable"] = json!(launcher);
    let modules = fixture.project.join("node_modules");
    let dependency = modules.join("fixture-dep");
    let actual = modules.join(".pnpm/fixture-dep@1.0.0/node_modules/fixture-dep");
    fs::create_dir_all(&actual)?;
    let hoisted = modules.join("hoisted-dep");
    fs::create_dir(&hoisted)?;
    fs::rename(dependency.join("index.js"), hoisted.join("index.js"))?;
    fs::write(
        actual.join("index.js"),
        "module.exports = require('hoisted-dep')",
    )?;
    fs::remove_dir(&dependency)?;
    copy::create_link(&actual, &dependency)?;
    let destination = fixture.target.join("node_modules");
    fs::create_dir_all(&destination)?;
    fs::write(destination.join("old.txt"), "keep original")?;
    let service = Service::default();
    let preview = service.analyze(&fixture.config)?;
    assert_eq!(preview["links"], 1);
    assert_eq!(preview["replacesExisting"], true);
    let result = service
        .start(&preview["id"])
        .map_err(|error| error.context(service.lock().progress.log.clone()))?;
    assert_eq!(result["phase"], "completed");
    assert!(result["log"]
        .as_str()
        .unwrap_or_default()
        .contains("OFFLINE_BUILD_OK"));
    assert!(!fixture.project.join("dist").exists());
    assert!(destination.join(".opai/verification.json").is_file());
    let backup = PathBuf::from(
        result["backupDirectory"]
            .as_str()
            .context("missing backup")?,
    );
    assert_eq!(fs::read_to_string(backup.join("old.txt"))?, "keep original");
    assert!(
        copy::resolve(&destination.join("fixture-dep"))?.starts_with(copy::resolve(&destination)?)
    );
    let relocated = fixture._root.path().join("relocated");
    fs::rename(destination, &relocated)?;
    let output = Command::new(preferences::find_executable("node.exe"))
        .arg(relocated.join(".opai/restore-links.cjs"))
        .output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(copy::resolve(&relocated.join("fixture-dep"))?.starts_with(copy::resolve(&relocated)?));
    Ok(())
}

#[test]
#[ignore = "requires Windows npm.cmd and Node.js"]
fn missing_transitive_dependency_cannot_resolve_from_the_old_destination() -> Result<()> {
    let fixture = Fixture::with_npm()?;
    let old = fixture.target.join("node_modules/old-only-dep");
    fs::create_dir_all(&old)?;
    fs::write(old.join("index.js"), "module.exports = 42")?;
    fs::write(
        fixture.project.join("node_modules/fixture-dep/index.js"),
        "module.exports = require('old-only-dep')",
    )?;
    let service = Service::default();
    let preview = service.analyze(&fixture.config)?;
    assert!(service.start(&preview["id"]).is_err());
    assert!(service
        .lock()
        .progress
        .log
        .contains("Cannot find module 'old-only-dep'"));
    assert!(old.join("index.js").is_file());
    Ok(())
}

#[test]
#[ignore = "requires Windows npm.cmd and Node.js"]
fn failed_build_and_cancellation_preserve_the_old_destination() -> Result<()> {
    let fixture = Fixture::with_npm()?;
    let old = fixture.target.join("node_modules");
    fs::create_dir_all(&old)?;
    fs::write(old.join("old.txt"), "original")?;
    let service = Arc::new(Service::default());
    fs::write(
        fixture.project.join("build.cjs"),
        "console.error('BUILD_ERROR'); process.exit(7)",
    )?;
    let preview = service.analyze(&fixture.config)?;
    assert!(service.start(&preview["id"]).is_err());
    assert!(service.lock().progress.log.contains("BUILD_ERROR"));
    assert_eq!(fs::read_to_string(old.join("old.txt"))?, "original");
    fs::write(
        fixture.project.join("build.cjs"),
        "console.log('WAIT_CANCEL'); setInterval(() => {}, 100)",
    )?;
    let preview = service.analyze(&fixture.config)?;
    let worker = service.clone();
    let join = thread::spawn(move || worker.start(&preview["id"]));
    let started = Instant::now();
    while !service.lock().progress.log.contains("WAIT_CANCEL")
        && started.elapsed() < Duration::from_secs(12)
    {
        thread::sleep(Duration::from_millis(100));
    }
    let read_log = service.lock().progress.log.contains("WAIT_CANCEL");
    assert!(service.cancel());
    assert!(join.join().unwrap().is_err());
    assert!(read_log);
    assert!(service.lock().progress.phase == Phase::Cancelled);
    assert_eq!(fs::read_dir(&fixture.target)?.count(), 1);
    assert_eq!(fs::read_to_string(old.join("old.txt"))?, "original");
    Ok(())
}

#[test]
#[ignore = "requires the prepared Maven fixture, Maven and a JDK"]
fn maven_offline_install_and_incomplete_cache() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .map(|directory| directory.join("artifacts/dependency-fixtures"))
        .find(|directory| directory.join("backend/pom.xml").is_file())
        .context("缺少准备好的 Maven 离线测试夹具。")?;
    let output = tempfile::tempdir()?;
    let mut config = json!({
        "id":"maven", "name":"offline", "kind":"maven",
        "projectDirectory":root.join("backend"),
        "targetDirectory":output.path().join("maven-success"),
        "repositoryDirectory":root.join("maven-cache"),
        "compilerExecutable":preferences::find_executable("mvn.cmd"),
        "buildScript":"build", "mavenSettings":root.join("settings.xml")
    });
    let service = Service::default();
    let preview = service.analyze(&config)?;
    let result = service
        .start(&preview["id"])
        .map_err(|error| error.context(service.lock().progress.log.clone()))?;
    assert!(result["log"]
        .as_str()
        .unwrap_or_default()
        .contains("BUILD SUCCESS"));
    assert!(output
        .path()
        .join(
            "maven-success/repository/opai/fixture/offline-backend/1.0.0/offline-backend-1.0.0.jar"
        )
        .is_file());
    let old = output.path().join("maven-failure/repository");
    fs::create_dir_all(&old)?;
    fs::write(old.join("old.txt"), "original")?;
    let partial = output.path().join("maven-success/repository");
    fs::remove_file(
        partial.join("org/apache/commons/commons-lang3/3.17.0/commons-lang3-3.17.0.jar"),
    )?;
    config["targetDirectory"] = json!(output.path().join("maven-failure"));
    config["repositoryDirectory"] = json!(partial);
    let incomplete = service.analyze(&config)?;
    assert!(service.start(&incomplete["id"]).is_err());
    assert_eq!(fs::read_to_string(old.join("old.txt"))?, "original");
    assert!(service.lock().progress.log.contains("offline"));
    Ok(())
}

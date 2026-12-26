use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

use anyhow::{bail, ensure, Context, Result};
use regex::Regex;
use roxmltree::{Document, Node};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

static PREFERENCES: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Frontend,
    Maven,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Configuration {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    pub project_directory: PathBuf,
    pub target_directory: PathBuf,
    pub repository_directory: PathBuf,
    pub compiler_executable: PathBuf,
    pub build_script: String,
    pub maven_settings: PathBuf,
}

impl Configuration {
    pub fn parse(input: &Value) -> Result<Self> {
        let mut config: Self = serde_json::from_value(input.clone()).context("无效的复制配置。")?;
        config.id = config.id.chars().take(100).collect();
        config.name = config.name.trim().chars().take(100).collect();
        config.build_script = config.build_script.trim().to_owned();
        ensure!(
            !config.id.contains('\0')
                && !config.name.contains('\0')
                && !config.build_script.contains('\0'),
            "无效的复制配置。"
        );
        for (path, label, required) in [
            (&mut config.project_directory, "项目目录", true),
            (&mut config.target_directory, "目标目录", true),
            (&mut config.compiler_executable, "构建工具", true),
            (
                &mut config.repository_directory,
                "Maven 仓库",
                config.kind == Kind::Maven,
            ),
            (&mut config.maven_settings, "Maven 设置文件", false),
        ] {
            let text = path.to_str().context("路径编码无效。")?.trim();
            ensure!(!text.contains(['\0', '"', '\r', '\n']), "{label}路径无效。");
            if required {
                ensure!(
                    Path::new(text).is_absolute(),
                    "{label}必须是完整的绝对路径。"
                );
            }
            *path = PathBuf::from(text);
        }
        if config.kind == Kind::Frontend {
            ensure!(
                !config.build_script.is_empty()
                    && config
                        .build_script
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b":_-".contains(&c)),
                "请输入有效的 npm 构建脚本名称。"
            );
        }
        Ok(config)
    }

    pub fn description(&self, final_destination: Option<&Path>) -> String {
        if self.kind == Kind::Frontend {
            return format!("npm --offline run {}", self.build_script);
        }
        if let Some(directory) = final_destination {
            let settings = directory.join(".opai").join("settings-offline.xml");
            format!(
                "mvn -B -o -s \"{}\" \"-Dmaven.repo.local={}\" install",
                settings.display(),
                directory.display()
            )
        } else {
            "mvn -B -o -s <复制出的设置文件> -Dmaven.repo.local=<复制出的仓库> install".into()
        }
    }
}

pub(super) fn find_executable(name: &str) -> PathBuf {
    let paths = env::var_os("PATH").unwrap_or_default();
    env::split_paths(&paths)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| file.is_file())
        .unwrap_or_default()
}

pub(super) fn repository_from_settings(xml: &str, home: &Path) -> Option<PathBuf> {
    let document = Document::parse(xml).ok()?;
    let value = document
        .descendants()
        .find(|node| node.is_element() && node.tag_name().name() == "localRepository")?
        .text()?
        .trim();
    let value = value.replace("${user.home}", home.to_str()?);
    let env_var = Regex::new(r"\$\{env\.([^}]+)\}").ok()?;
    let expanded = env_var.replace_all(&value, |caps: &regex::Captures| {
        env::var(&caps[1]).unwrap_or_else(|_| caps[0].to_string())
    });
    let repository = PathBuf::from(expanded.as_ref());
    (repository.is_absolute() && !expanded.contains("${")).then_some(repository)
}

fn write_setting(node: Node<'_, '_>, output: &mut String) {
    if node.is_text() {
        let text = node.text().unwrap_or_default();
        output.push_str(
            &text
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;"),
        );
        return;
    }
    if !node.is_element() {
        return;
    }
    let name = node.tag_name().name();
    let lower = name.to_ascii_lowercase();
    if [
        "username",
        "password",
        "passphrase",
        "secret",
        "token",
        "privatekey",
        "apikey",
    ]
    .iter()
    .any(|field| lower.contains(field))
        || matches!(lower.as_str(), "servers" | "proxies")
    {
        return;
    }
    output.push('<');
    output.push_str(name);
    output.push('>');
    for child in node.children() {
        write_setting(child, output);
    }
    output.push_str("</");
    output.push_str(name);
    output.push('>');
}

pub(super) fn offline_settings(xml: &str) -> Result<String> {
    let mut output = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<settings xmlns=\"http://maven.apache.org/SETTINGS/1.0.0\"><offline>true</offline>\n",
    );
    if !xml.trim().is_empty() {
        let document = Document::parse(xml).context("无法解析 Maven 设置文件。")?;
        let root = document.root_element();
        ensure!(
            root.tag_name().name() == "settings",
            "请选择有效的 Maven settings.xml。"
        );
        for child in root.children().filter(Node::is_element) {
            if matches!(
                child.tag_name().name(),
                "mirrors" | "profiles" | "activeProfiles" | "pluginGroups"
            ) {
                write_setting(child, &mut output);
                output.push('\n');
            }
        }
    }
    output.push_str("</settings>\n");
    Ok(output)
}

fn defaults(configurations: Vec<Configuration>) -> Value {
    let home = PathBuf::from(env::var_os("USERPROFILE").unwrap_or_default());
    let m2 = home.join(".m2");
    let user_settings = m2.join("settings.xml");
    let global_settings = env::var_os("MAVEN_HOME")
        .or_else(|| env::var_os("M2_HOME"))
        .map(|directory| PathBuf::from(directory).join("conf/settings.xml"));
    let mut repository = m2.join("repository");
    for path in global_settings
        .iter()
        .chain(std::iter::once(&user_settings))
    {
        if let Some(found) = fs::read_to_string(path)
            .ok()
            .and_then(|xml| repository_from_settings(&xml, &home))
        {
            repository = found;
        }
    }
    json!({
        "configurations": configurations,
        "defaultRepository": repository,
        "defaultMavenSettings": user_settings.is_file().then_some(user_settings).unwrap_or_default(),
        "defaultNpm": find_executable("npm.cmd"),
        "defaultMaven": find_executable("mvn.cmd")
    })
}

fn load(file: &Path) -> Result<Vec<Configuration>> {
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let items: Vec<Value> = serde_json::from_slice(&bytes)?;
    items.iter().map(Configuration::parse).collect()
}

pub(super) fn handle(directory: &Path, method: &str, input: &Value) -> Result<Value> {
    let _guard = PREFERENCES
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let file = directory.join("dependency-copy.json");
    let mut items =
        load(&file).with_context(|| format!("依赖复制配置无法读取，请检查 {}", file.display()))?;
    match method {
        "load" => return Ok(defaults(items)),
        "save" => {
            let mut config = Configuration::parse(input)?;
            if config.id.is_empty() {
                config.id = Uuid::new_v4().to_string();
            }
            if config.name.is_empty() {
                config.name = config
                    .project_directory
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
            }
            if let Some(existing) = items.iter_mut().find(|item| item.id == config.id) {
                *existing = config;
            } else {
                items.push(config);
            }
        }
        "remove" => {
            let id = input.as_str().context("无效的配置。")?;
            items.retain(|item| item.id != id);
        }
        _ => bail!("未知的依赖配置操作。"),
    }
    fs::create_dir_all(directory)?;
    let mut temp = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer_pretty(&mut temp, &items)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist(&file).context("无法保存依赖复制配置。")?;
    Ok(serde_json::to_value(items)?)
}

//! Offline dependency export. The preview is single-use and the old destination remains
//! available until a real build against the staged copy has succeeded.
mod build;
mod copy;
mod preferences;
#[cfg(test)]
mod tests;

use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, MutexGuard, OnceLock,
    },
    time::{Duration, Instant},
};

use anyhow::{bail, ensure, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};

use copy::Plan;
use preferences::Configuration;

#[derive(Default, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    #[default]
    Idle,
    Analyzing,
    Ready,
    Copying,
    Validating,
    Committing,
    Completed,
    Cancelled,
    Failed,
}

impl Phase {
    fn cancellable(self) -> bool {
        matches!(self, Self::Analyzing | Self::Copying | Self::Validating)
    }

    fn busy(self) -> bool {
        self.cancellable() || self == Self::Committing
    }
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    phase: Phase,
    configuration_id: String,
    files: u64,
    copied_files: u64,
    bytes: u64,
    copied_bytes: u64,
    links: u64,
    current_file: String,
    destination: PathBuf,
    backup_directory: Option<PathBuf>,
    error: Option<String>,
    log: String,
    command: String,
}

#[derive(Default)]
struct State {
    progress: Progress,
    plan: Option<Plan>,
}

#[derive(Default)]
struct Service {
    state: Mutex<State>,
    cancelled: AtomicBool,
}

fn service() -> &'static Service {
    static INSTANCE: OnceLock<Service> = OnceLock::new();
    INSTANCE.get_or_init(Service::default)
}

struct Job<'a> {
    owner: &'a Service,
    progress: Progress,
    last_event: Option<Instant>,
}

impl Job<'_> {
    fn check(&self) -> Result<()> {
        ensure!(!self.owner.cancelled.load(Ordering::Acquire), "已取消");
        Ok(())
    }

    fn publish(&mut self, force: bool) -> bool {
        if !force
            && self
                .last_event
                .is_some_and(|last| last.elapsed() < Duration::from_millis(120))
        {
            return false;
        }
        self.last_event = Some(Instant::now());
        self.owner.lock().progress = self.progress.clone();
        self.notify();
        true
    }

    fn notify(&self) {
        #[cfg(not(test))]
        crate::emit("dependencies:progress", json!(self.progress));
    }

    fn begin_commit(&mut self) -> Result<()> {
        // Accept cancellation and switch to the non-cancellable phase under one lock.
        let mut state = self.owner.lock();
        self.check()?;
        self.progress.phase = Phase::Committing;
        self.progress.current_file.clear();
        state.progress = self.progress.clone();
        drop(state);
        self.notify();
        Ok(())
    }

    fn fail(&mut self, error: anyhow::Error) -> anyhow::Error {
        let message = format!("{error:#}");
        self.progress.phase = if self.owner.cancelled.load(Ordering::Acquire) {
            Phase::Cancelled
        } else {
            Phase::Failed
        };
        self.progress.error = (message != "已取消").then_some(message.clone());
        self.progress.current_file.clear();
        self.publish(true);
        anyhow::anyhow!(message)
    }
}

impl Service {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn cancel(&self) -> bool {
        let state = self.lock();
        if !state.progress.phase.cancellable() {
            return false;
        }
        self.cancelled.store(true, Ordering::Release);
        true
    }

    fn analyze(&self, input: &Value) -> Result<Value> {
        let mut job = {
            let mut state = self.lock();
            ensure!(!state.progress.phase.busy(), "已有复制任务正在执行。");
            state.plan = None;
            self.cancelled.store(false, Ordering::Release);
            state.progress = Progress {
                phase: Phase::Analyzing,
                ..Progress::default()
            };
            Job {
                owner: self,
                progress: state.progress.clone(),
                last_event: None,
            }
        };
        job.notify();
        let outcome =
            Configuration::parse(input).and_then(|config| Plan::analyze(config, &mut job));
        let plan = outcome.map_err(|error| job.fail(error))?;
        let preview = json!(plan.preview);
        let mut state = self.lock();
        if let Err(error) = job.check() {
            drop(state);
            return Err(job.fail(error));
        }
        job.progress.phase = Phase::Ready;
        job.progress.current_file.clear();
        job.progress.command = plan.preview.command.clone();
        state.progress = job.progress.clone();
        state.plan = Some(plan);
        drop(state);
        job.notify();
        Ok(preview)
    }

    fn start(&self, id: &Value) -> Result<Value> {
        let (plan, mut job) = {
            let mut state = self.lock();
            ensure!(!state.progress.phase.busy(), "已有复制任务正在执行。");
            let expected = state.plan.as_ref().map(|plan| plan.preview.id.as_str());
            ensure!(
                expected.is_some() && expected == id.as_str(),
                "复制预览已失效，请重新检查目录。"
            );
            let plan = state
                .plan
                .take()
                .context("复制预览已失效，请重新检查目录。")?;
            self.cancelled.store(false, Ordering::Release);
            state.progress.phase = Phase::Copying;
            let job = Job {
                owner: self,
                progress: state.progress.clone(),
                last_event: None,
            };
            (plan, job)
        };
        job.notify();
        plan.copy(&mut job).map_err(|error| job.fail(error))?;
        job.progress.phase = Phase::Completed;
        job.publish(true);
        Ok(json!(job.progress))
    }
}

pub fn is_busy() -> bool {
    service().lock().progress.phase.busy()
}

pub fn can_open(path: &Path) -> bool {
    let state = service().lock();
    let progress = &state.progress;
    (progress.phase == Phase::Completed && path == progress.destination
        || progress.backup_directory.as_deref() == Some(path))
        && path.is_dir()
}

pub fn handle(method: &str, args: &[Value]) -> Result<Value> {
    let input = args.first().unwrap_or(&Value::Null);
    match method {
        "load" | "save" | "remove" => preferences::handle(&crate::data_dir(), method, input),
        "state" => Ok(json!(service().lock().progress)),
        "analyze" => service().analyze(input),
        "start" => service().start(input),
        "cancel" => Ok(json!(service().cancel())),
        _ => bail!("未知的依赖复制操作。"),
    }
}

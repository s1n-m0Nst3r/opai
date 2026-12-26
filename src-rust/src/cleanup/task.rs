use super::*;

const LOCKS: &str = include_str!("../../windows/win32-locks.ps1");
static JOBS: Lazy<Mutex<VecDeque<Arc<Job>>>> = Lazy::new(|| Mutex::new(VecDeque::new()));
static ACTIVE: AtomicBool = AtomicBool::new(false);

pub(super) fn busy() -> bool {
    ACTIVE.load(Ordering::Acquire)
}

struct Running;
impl Running {
    fn acquire() -> Result<Self> {
        ensure!(
            ACTIVE
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok(),
            "当前已有任务在运行。"
        );
        let token = Self;
        ensure!(!index::scanning(), "请先完成扫描。");
        Ok(token)
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        ACTIVE.store(false, Ordering::Release)
    }
}

struct Job {
    id: String,
    dir: PathBuf,
    state: Mutex<Value>,
    cancel: AtomicBool,
    processes: Mutex<Value>,
}

pub(super) struct Worker {
    job: Arc<Job>,
    db: Connection,
    progress: Value,
    last: Instant,
    begin: Instant,
    pub zip: Value,
    pub output: Value,
    budget: u64,
    staged_files: u64,
    staged_bytes: u64,
}

pub(super) fn start(request: Value) -> Result<Value> {
    let token = Running::acquire()?;
    let kind = text(&request["kind"]);
    let snapshot = if kind == "restore" {
        ensure!(request["restore"].is_object(), "缺少还原参数。");
        None
    } else {
        Some(index::take(&request)?)
    };
    let id = uuid();
    let dir = state_dir().join("tasks").join(&id);
    fs::create_dir_all(&dir)?;
    let db = database(&dir)?;
    db.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE results(path TEXT,size INTEGER,status TEXT,reason TEXT,archive TEXT,batch TEXT);
        CREATE TABLE locked(path TEXT PRIMARY KEY,size INTEGER,mtime INTEGER,sha TEXT);")?;
    let progress = json!({"taskId":id,"kind":kind,"phase":"preparing","files":0,"bytes":0,"doneFiles":0,
        "doneBytes":0,"ok":0,"skipped":0,"failed":0,"current":"","message":"准备中","memory":null,"startedAt":now()});
    let job = Arc::new(Job {
        id: id.clone(),
        dir,
        cancel: AtomicBool::new(false),
        processes: Mutex::new(Value::Null),
        state: Mutex::new(
            json!({"taskId":id,"kind":kind,"phase":"preparing","progress":progress,"result":null}),
        ),
    });
    let budget = preferences(None)?["memoryBudgetMb"].as_u64().unwrap_or(256) << 20;
    let mut jobs = lock(&JOBS);
    let worker_job = job.clone();
    std::thread::Builder::new()
        .name("cleanup-task".into())
        .spawn(move || {
            let mut worker = Worker {
                job: worker_job,
                db,
                progress,
                last: Instant::now(),
                begin: Instant::now(),
                zip: Value::Null,
                output: Value::Null,
                budget,
                staged_files: 0,
                staged_bytes: 0,
            };
            let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match snapshot {
                Some(snapshot) => backup::run(&mut worker, snapshot),
                None => restore::run(&mut worker, &request["restore"]),
            }))
            .unwrap_or_else(|_| Err(anyhow!("归集任务意外中断。")));
            worker.finish(run, token);
        })?;
    if jobs.len() >= 30 {
        jobs.pop_front();
    }
    jobs.push_back(job.clone());
    Ok(json!({"taskId":id}))
}

#[cfg(windows)]
fn memory(budget: u64) -> Value {
    #[repr(C)]
    #[derive(Default)]
    struct Counters {
        size: u32,
        faults: u32,
        peak_rss: usize,
        rss: usize,
        paged_peak: usize,
        paged: usize,
        nonpaged_peak: usize,
        nonpaged: usize,
        page_file: usize,
        peak_page_file: usize,
        private: usize,
    }
    #[link(name = "psapi")]
    extern "system" {
        fn GetProcessMemoryInfo(handle: isize, counters: *mut Counters, size: u32) -> i32;
    }
    let mut info = Counters {
        size: std::mem::size_of::<Counters>() as u32,
        ..Default::default()
    };
    // The pseudo-handle -1 is the current process. No process handle is retained.
    if unsafe { GetProcessMemoryInfo(-1, &mut info, info.size) } == 0 {
        return Value::Null;
    }
    json!({"rss":info.rss,"heapUsed":0,"heapTotal":0,"external":0,"arrayBuffers":0,
        "privateBytes":info.private,"peakPrivateBytes":info.peak_page_file,"peakRss":info.peak_rss,"budgetBytes":budget})
}
#[cfg(not(windows))]
fn memory(_: u64) -> Value {
    Value::Null
}

impl Worker {
    pub fn cancel(&self) -> &AtomicBool {
        &self.job.cancel
    }
    pub fn totals(&mut self, files: u64, bytes: u64) {
        self.progress["files"] = json!(files);
        self.progress["bytes"] = json!(bytes);
    }
    pub fn phase(&mut self, phase: &str, message: &str) -> Result<()> {
        self.progress["phase"] = json!(phase);
        self.progress["message"] = json!(message);
        self.publish()
    }
    pub fn current(&mut self, path: &str) -> Result<()> {
        check_cancel(self.cancel())?;
        if self.last.elapsed() >= Duration::from_millis(250) {
            self.progress["current"] = json!(path);
            self.publish()?;
        }
        Ok(())
    }
    // A file in the temporary ZIP advances progress, but only becomes a successful
    // result once validation and the final rename have both succeeded.
    pub fn staged(&mut self, size: u64) {
        self.staged_files += 1;
        self.staged_bytes += size;
    }
    pub fn committed(&mut self, size: u64) {
        self.staged_files -= 1;
        self.staged_bytes -= size;
    }
    fn publish(&mut self) -> Result<()> {
        check_cancel(self.cancel())?;
        let sample = memory(self.budget);
        ensure!(
            sample["privateBytes"].as_u64().unwrap_or(0) < self.budget,
            "内存达到预算上限，任务已停止。"
        );
        self.progress["memory"] = sample;
        let mut display = self.progress.clone();
        display["doneFiles"] =
            json!(display["doneFiles"].as_u64().unwrap_or(0) + self.staged_files);
        display["doneBytes"] =
            json!(display["doneBytes"].as_u64().unwrap_or(0) + self.staged_bytes);
        let mut state = lock(&self.job.state);
        state["phase"] = display["phase"].clone();
        state["progress"] = display.clone();
        drop(state);
        crate::emit("cleanup:progress", display);
        self.last = Instant::now();
        Ok(())
    }
    pub fn record(
        &mut self,
        path: &str,
        size: u64,
        status: &str,
        reason: Option<&str>,
        entry: Option<&str>,
        batch: Option<&str>,
    ) -> Result<()> {
        self.db.execute(
            "INSERT INTO results VALUES(?,?,?,?,?,?)",
            params![path, size, status, reason, entry, batch],
        )?;
        for (name, inc) in [(status, 1), ("doneFiles", 1), ("doneBytes", size)] {
            self.progress[name] = json!(self.progress[name].as_u64().unwrap_or(0) + inc);
        }
        self.current(path)
    }
    pub fn delete(
        &mut self,
        path: &str,
        size: u64,
        mtime: i64,
        sha: Option<&str>,
        entry: Option<&str>,
        batch: Option<&str>,
    ) -> Result<()> {
        self.current(path)?;
        match unlink(path, size, mtime, sha, self.cancel()) {
            Ok(()) => self.record(path, size, "ok", None, entry, batch),
            Err(e) => {
                if e.downcast_ref::<io::Error>()
                    .is_some_and(|e| matches!(e.raw_os_error(), Some(32 | 33 | 5)))
                {
                    self.db.execute(
                        "INSERT OR REPLACE INTO locked VALUES(?,?,?,?)",
                        params![path, size, mtime, sha],
                    )?;
                }
                self.record(path, size, "failed", Some(&e.to_string()), entry, batch)
            }
        }
    }
    fn finish(&mut self, run: Result<()>, token: Running) {
        let error = run.err().map(|e| format!("{e:#}"));
        let cancelled = error.is_some() && self.cancel().load(Ordering::Relaxed);
        let resource = error
            .as_ref()
            .is_some_and(|msg| msg.contains("内存达到") || msg.contains("空间不足"));
        let phase = if cancelled {
            "cancelled"
        } else if resource {
            "resource"
        } else if error.is_some() {
            "failed"
        } else {
            "completed"
        };
        self.progress["phase"] = json!(phase);
        self.progress["current"] = json!("");
        self.progress["message"] = json!(error.as_deref().unwrap_or("操作完成"));
        let result = json!({"taskId":self.job.id,"phase":phase,"ok":self.progress["ok"],"skipped":self.progress["skipped"],
            "failed":self.progress["failed"],"bytes":self.progress["doneBytes"],"durationMs":self.begin.elapsed().as_millis(),
            "zipPath":self.zip,"outputPath":self.output,"error":error,"cancelled":cancelled,"resource":resource,
            "logPath":self.job.dir.join("index.sqlite")});
        let mut state = lock(&self.job.state);
        state["phase"] = json!(phase);
        state["progress"] = self.progress.clone();
        state["result"] = result;
        drop(state);
        drop(token);
        crate::emit("cleanup:progress", self.progress.clone());
    }
}

pub(super) fn source(path: &str, size: u64, mtime: i64) -> Result<PathBuf> {
    let path = absolute(path)?;
    check_path(&path)?;
    let meta = fs::symlink_metadata(&path)?;
    ensure!(
        meta.is_file() && !is_reparse(&meta) && meta.len() == size && modified(&meta)? == mtime,
        "文件已变更，已保留原文件。"
    );
    Ok(path)
}

fn unlink(path: &str, size: u64, mtime: i64, sha: Option<&str>, cancel: &AtomicBool) -> Result<()> {
    let target = source(path, size, mtime)?;
    if let Some(expected) = sha {
        let (hash, _) =
            archive::transfer(&mut File::open(&target)?, &mut io::sink(), size, cancel)?;
        ensure!(hash == expected, "源文件内容已变化，已保留原文件。");
        source(path, size, mtime)?;
    }
    check_cancel(cancel)?;
    fs::remove_file(target)?;
    Ok(())
}

fn results(job: &Job, query: &Value) -> Result<Value> {
    let db = database(&job.dir)?;
    let (page, size, offset) = index::limits(query);
    let search = text(&query["search"]).trim();
    let mut result=db.query_row(&format!("SELECT count(*),count(*) FILTER (WHERE status='ok'),count(*) FILTER (WHERE status='skipped'),count(*) FILTER (WHERE status='failed') FROM results WHERE {}",index::FILTER),
        [search],|r|Ok(json!({"page":page,"pageSize":size,"total":r.get::<_,i64>(0)?,"ok":r.get::<_,i64>(1)?,
            "skipped":r.get::<_,i64>(2)?,"failed":r.get::<_,i64>(3)?})))?;
    let mut stmt = db.prepare(&format!(
        "SELECT path,size,status,reason,archive,batch FROM results WHERE {} LIMIT ?2 OFFSET ?3",
        index::FILTER
    ))?;
    let rows=stmt.query_map(params![search,size,offset],|r|Ok(json!({"path":r.get::<_,String>(0)?,"size":r.get::<_,u64>(1)?,
        "status":r.get::<_,String>(2)?,"reason":r.get::<_,Option<String>>(3)?,"zipEntry":r.get::<_,Option<String>>(4)?,
        "batchId":r.get::<_,Option<String>>(5)?,"lockedBy":null})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    result["rows"] = Value::Array(rows);
    Ok(result)
}

fn export(job: &Job) -> Result<Value> {
    let path = job.dir.join("failures.csv");
    let mut temp = NamedTempFile::new_in(&job.dir)?;
    {
        let mut output = BufWriter::new(&mut temp);
        writeln!(output, "\u{feff}路径,状态,原因")?;
        let db = database(&job.dir)?;
        let mut stmt =
            db.prepare("SELECT path,status,coalesce(reason,'') FROM results WHERE status!='ok'")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            for i in 0..3 {
                let value: String = row.get(i)?;
                if i > 0 {
                    write!(output, ",")?;
                }
                let prefix = if value.trim_start().starts_with(['=', '+', '-', '@']) {
                    "'"
                } else {
                    ""
                };
                write!(output, "\"{}{}\"", prefix, value.replace('"', "\"\""))?;
            }
            writeln!(output)?;
        }
        output.flush()?;
    }
    temp.persist(&path)?;
    Ok(json!(path))
}

#[cfg(windows)]
fn parent_pid() -> u32 {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::*,
    };
    // Enumerate only to protect our own parent from lock resolution.
    unsafe {
        let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if handle == INVALID_HANDLE_VALUE {
            return 0;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        let mut found = Process32FirstW(handle, &mut entry);
        while found != 0 && entry.th32ProcessID != std::process::id() {
            found = Process32NextW(handle, &mut entry);
        }
        CloseHandle(handle);
        if found != 0 {
            entry.th32ParentProcessID
        } else {
            0
        }
    }
}
#[cfg(not(windows))]
fn parent_pid() -> u32 {
    0
}

fn processes(job: &Job) -> Result<Vec<Value>> {
    let db = database(&job.dir)?;
    let mut stmt = db.prepare("SELECT path FROM locked LIMIT 64")?;
    let files = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if files.is_empty() {
        return Ok(vec![]);
    }
    let data = crate::powershell(LOCKS, &json!({"action":"locks","files":files}))?;
    let parent = parent_pid();
    let mut map: HashMap<u32, Value> = HashMap::new();
    for row in data["rows"].as_array().into_iter().flatten() {
        let Some(pid) = row["pid"]
            .as_u64()
            .and_then(|p| u32::try_from(p).ok())
            .filter(|p| *p > 0)
        else {
            continue;
        };
        let name = text(&row["name"]).trim().to_lowercase();
        let protected = matches!(
            name.trim_end_matches(".exe"),
            "" | "system"
                | "idle"
                | "smss"
                | "csrss"
                | "wininit"
                | "winlogon"
                | "services"
                | "lsass"
                | "svchost"
                | "fontdrvhost"
                | "dwm"
                | "audiodg"
                | "registry"
                | "memory compression"
        );
        let safe = pid > 4
            && parent != 0
            && pid != parent
            && pid != std::process::id()
            && !protected
            && row["sessionId"].as_i64().unwrap_or(0) > 0
            && !text(&row["startedAt"]).is_empty();
        let entry = map.entry(pid).or_insert_with(|| {
            json!({"pid":pid,"name":row["name"],"startedAt":row["startedAt"],"files":[],
            "safe":safe,"reason":if safe{None}else{Some("系统进程或无法确认进程身份。")}})
        });
        if !safe || entry["startedAt"] != row["startedAt"] {
            entry["safe"] = json!(false);
        }
        entry["files"]
            .as_array_mut()
            .unwrap()
            .push(row["file"].clone());
    }
    Ok(map.into_values().collect())
}

fn resolve(job: &Job, pids: &Value) -> Result<Value> {
    let _token = Running::acquire()?;
    ensure!(
        lock(&job.state)["phase"] == "completed",
        "任务未完成，无法解除占用。"
    );
    let saved = lock(&job.processes).take();
    let current = processes(job)?;
    let mut closed = 0;
    let mut killed = 0;
    let mut failed = Vec::new();
    let mut retry = HashSet::new();
    for proc in current.iter().filter(|item| {
        item["safe"] == true
            && pids
                .as_array()
                .is_some_and(|ids| ids.contains(&item["pid"]))
    }) {
        if !saved
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row == proc))
        {
            failed.push("进程身份或占用文件已改变。".into());
            continue;
        }
        let result = crate::powershell(
            LOCKS,
            &json!({"action":"close","pid":proc["pid"],"expectedStartedAt":proc["startedAt"]}),
        )?;
        if result["closed"] == true {
            closed += 1;
            if result["killed"] == true {
                killed += 1;
            }
            retry.extend(strings(&proc["files"]));
        } else {
            failed.push(text(&result["error"]).to_string());
        }
    }
    let db = database(&job.dir)?;
    for path in retry {
        let (size, mtime, sha): (u64, i64, Option<String>) = db.query_row(
            "SELECT size,mtime,sha FROM locked WHERE path=?",
            [path],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        match unlink(path, size, mtime, sha.as_deref(), &job.cancel) {
            Err(e) => failed.push(format!("{path}：{e}")),
            Ok(()) => {
                db.execute("DELETE FROM locked WHERE path=?", [path])?;
                db.execute(
                    "UPDATE results SET status='ok',reason=NULL WHERE path=? AND status='failed'",
                    [path],
                )?;
                let mut state = lock(&job.state);
                for key in ["progress", "result"] {
                    state[key]["ok"] = json!(state[key]["ok"].as_u64().unwrap_or(0) + 1);
                    state[key]["failed"] =
                        json!(state[key]["failed"].as_u64().unwrap_or(0).saturating_sub(1));
                }
            }
        }
    }
    Ok(json!({"closed":closed,"killed":killed,"failed":failed}))
}

pub(super) fn handle(method: &str, id: &str, arg: &Value) -> Result<Value> {
    let job = lock(&JOBS)
        .iter()
        .find(|j| j.id == id)
        .cloned()
        .context("未找到归集任务。")?;
    match method {
        "task-state" => Ok(lock(&job.state).clone()),
        "task-cancel" => {
            job.cancel.store(true, Ordering::Relaxed);
            Ok(Value::Null)
        }
        "task-results" => results(&job, arg),
        "export" => export(&job),
        "locks" => {
            let rows = Value::Array(processes(&job)?);
            *lock(&job.processes) = rows.clone();
            Ok(rows)
        }
        "resolve-locks" => resolve(&job, arg),
        _ => bail!("未知的任务操作。"),
    }
}

// SPDX-License-Identifier: Apache-2.0
//! Native JVM jobs. File grants and permission to run project code are
//! independent. No project can ask the host to execute an arbitrary command.
use crate::workspace::{field, source, valid, version, Reply, Workspace};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
#[path = "jvm_analysis.rs"]
mod analysis;
#[path = "jvm_builder.rs"]
mod builder;
#[path = "jvm_profile.rs"]
pub mod profile;
#[path = "jvm_run.rs"]
mod run;
#[cfg(test)]
#[path = "jvm_tests.rs"]
mod tests;

type ResultOf<T> = Result<T, String>;
type Emit = Arc<dyn Fn(Value) -> bool + Send + Sync>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn file_name(name: &str) -> String {
    format!("{name}{}", env::consts::EXE_SUFFIX)
}

#[derive(Clone)]
struct Tools {
    jdk: Option<PathBuf>,
    kotlin: Option<PathBuf>,
    gradle: Option<PathBuf>,
    maven: Option<PathBuf>,
}
impl Tools {
    fn detect() -> Self {
        let path = env::var_os("PATH").unwrap_or_default();
        let bins: Vec<_> = env::split_paths(&path)
            .filter(|p| p.is_absolute())
            .collect();
        let resolve = |names: &[&str], check: &dyn Fn(&Path) -> bool| {
            names
                .iter()
                .filter_map(env::var_os)
                .map(PathBuf::from)
                .chain(bins.iter().filter_map(|b| b.parent().map(Path::to_owned)))
                .find(|p| p.is_absolute() && check(p))
        };
        Self {
            jdk: resolve(&["JAVA_HOME"], &|p| {
                ["java", "javac"]
                    .iter()
                    .all(|s| p.join("bin").join(file_name(s)).is_file())
            }),
            kotlin: resolve(&["KOTLIN_HOME"], &|p| {
                p.join("lib/kotlin-compiler.jar").is_file()
                    && p.join("lib/kotlin-stdlib.jar").is_file()
            }),
            gradle: resolve(&["GRADLE_HOME"], &|p| {
                jar_in(&p.join("lib"), "gradle-launcher-").is_some()
            }),
            maven: resolve(&["MAVEN_HOME", "M2_HOME"], &|p| {
                jar_in(&p.join("boot"), "plexus-classworlds-").is_some()
            }),
        }
    }
    fn available(&self) -> Value {
        let mut tools = json!({});
        if let Some(root) = &self.jdk {
            tools["java"] = json!(root.join("bin").join(file_name("java")));
            tools["javac"] = json!(root.join("bin").join(file_name("javac")));
        }
        for (key, root) in [
            ("kotlinc", &self.kotlin),
            ("gradle", &self.gradle),
            ("mvn", &self.maven),
        ] {
            if let Some(root) = root {
                tools[key] = json!(root)
            }
        }
        tools
    }
    fn command(&self, name: &str) -> ResultOf<Command> {
        let root = self
            .jdk
            .as_ref()
            .ok_or("Set JAVA_HOME to a JDK 21 installation and reopen Impulse.")?;
        let mut cmd = Command::new(root.join("bin").join(file_name(name)));
        // Do not inherit JVM option injection, arbitrary class paths or an
        // implicit current-directory PATH entry from the launching shell.
        cmd.env_clear();
        for key in [
            "SystemRoot",
            "SystemDrive",
            "WINDIR",
            "TEMP",
            "TMP",
            "TMPDIR",
            "COMSPEC",
            "HOMEDRIVE",
            "HOMEPATH",
            "USERPROFILE",
            "USERNAME",
            "APPDATA",
            "LOCALAPPDATA",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramData",
            "NUMBER_OF_PROCESSORS",
            "PROCESSOR_ARCHITECTURE",
            "HOME",
            "USER",
            "LANG",
            "LC_ALL",
            "GRADLE_USER_HOME",
            "ANDROID_HOME",
            "ANDROID_SDK_ROOT",
            "MAVEN_USER_HOME",
        ] {
            if let Some(v) = env::var_os(key) {
                cmd.env(key, v);
            }
        }
        let mut paths = vec![root.join("bin")];
        for h in [&self.kotlin, &self.gradle, &self.maven]
            .into_iter()
            .flatten()
        {
            paths.push(h.join("bin"));
        }
        let path = env::var_os("PATH").unwrap_or_default();
        paths.extend(env::split_paths(&path).filter(|p| p.is_absolute()));
        cmd.env("JAVA_HOME", root)
            .env("PATH", env::join_paths(paths).map_err(err)?);
        cmd.arg(if matches!(name, "javac" | "jcmd") {
            "-J-Dfile.encoding=UTF-8"
        } else {
            "-Dfile.encoding=UTF-8"
        });
        Ok(cmd)
    }
}
fn jar_in(dir: &Path, prefix: &str) -> Option<PathBuf> {
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|f| f.path())
        .find(|p| {
            p.file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with(prefix) && s.ends_with(".jar"))
                && p.is_file()
        })
}
fn code(path: &str) -> bool {
    path.ends_with(".java") || path.ends_with(".kt")
}
fn build_path(p: &str) -> bool {
    valid(p)
        && source(p)
        && (code(p)
            || p.ends_with(".kts")
            || p.ends_with(".gradle")
            || p.rsplit('/').next() == Some("pom.xml"))
}
fn entry(name: &str) -> bool {
    name.len() <= 512
        && name.split('.').all(|s| {
            !s.is_empty()
                && s.chars().enumerate().all(|(i, c)| {
                    c == '_' || c == '$' || c.is_alphabetic() || (i > 0 && c.is_numeric())
                })
        })
}
fn line(a: &Value) -> ResultOf<u64> {
    a["line"]
        .as_u64()
        .filter(|n| (1..=10_000_000).contains(n))
        .ok_or("Choose a valid source line.".into())
}
fn location(a: &Value) -> ResultOf<String> {
    let p = field(a, "path")?;
    if !valid(p) || !code(p) {
        return Err("Choose a Java or Kotlin source file.".into());
    }
    Ok(format!("{}\t{}", B64.encode(p), line(a)?))
}
fn thread_message(a: &Value) -> ResultOf<String> {
    match (a["pause"].as_u64(), a["thread"].as_u64()) {
        (Some(p @ 1..=2_000_000_000), Some(i @ 0..=127)) => Ok(format!("thread\t{p}\t{i}\n")),
        _ => Err("Choose a thread from the current debugger pause.".into()),
    }
}
fn exception_mode<'a>(a: &'a Value, key: &str) -> ResultOf<&'a str> {
    match a[key].as_str() {
        Some(m @ ("off" | "all" | "uncaught" | "caught")) => Ok(m),
        _ => Err("Choose caught, uncaught, all or no exceptions.".into()),
    }
}
fn points(a: &Value) -> ResultOf<String> {
    let mut result = "breakpoints2".to_owned();
    let Some(items) = a["points"].as_array() else {
        return Ok(result + "\n");
    };
    if items.len() > 1000 {
        return Err("Use up to 1,000 breakpoints.".into());
    }
    for item in items.iter().filter(|p| p["enabled"] != false) {
        let cond = item["condition"].as_str().unwrap_or_default();
        let log = item["logMessage"].as_str().unwrap_or_default();
        let hits = match &item["hitCount"] {
            Value::Null => 0,
            value => value
                .as_u64()
                .filter(|n| *n <= 1_000_000_000)
                .ok_or("Enter a hit count between 0 and 1,000,000,000.")?,
        };
        if cond.len() > 2048 || log.len() > 2048 || cond.contains('\0') || log.contains('\0') {
            return Err("Shorten the breakpoint condition or message.".into());
        }
        result.push_str(&format!(
            "\t{}\t{}\t{}\t{hits}",
            location(item)?,
            B64.encode(cond),
            B64.encode(log)
        ));
        if result.len() > 256 * 1024 {
            return Err("Reduce the total size of the breakpoints.".into());
        }
    }
    Ok(result + "\n")
}
fn evaluate_message(a: &Value) -> ResultOf<String> {
    let number = |key: &str, min: u64, max: u64| {
        a[key]
            .as_u64()
            .filter(|n| *n >= min && *n <= max)
            .ok_or("Select an active debugger frame.")
    };
    let request = number("request", 1, 2_000_000_000)?;
    let pause = number("pause", 1, 2_000_000_000)?;
    let frame = number("frame", 0, 47)?;
    let values = strings(&a["expressions"], 32)?;
    if values.is_empty() {
        return Err("Enter at least one expression.".into());
    }
    let mut result = format!("evaluate\t{request}\t{pause}\t{frame}");
    for expr in values {
        if expr.trim().is_empty() || expr.len() > 2048 {
            return Err("Use 1 to 2,048 bytes per expression.".into());
        }
        result.push('\t');
        result.push_str(&B64.encode(expr))
    }
    result.push('\n');
    Ok(result)
}
fn strings(v: &Value, max: usize) -> ResultOf<Vec<String>> {
    let values = v
        .as_array()
        .filter(|l| l.len() <= max)
        .ok_or("Unexpected JVM argument list.")?;
    values
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|s| s.len() <= 8192 && !s.contains('\0'))
                .map(str::to_owned)
                .ok_or("Invalid JVM argument.".into())
        })
        .collect()
}
struct Scratch(PathBuf);
impl Scratch {
    fn create(data: &Path) -> ResultOf<Self> {
        fs::create_dir_all(data).map_err(err)?;
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(err)?
            .as_nanos();
        // On some filesystems concurrent callers see the same timestamp.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = data.join(format!("jvm-{}-{stamp}-{n}", std::process::id()));
        #[allow(unused_mut)]
        let mut dir = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dir.mode(0o700);
        }
        dir.create(&path).map_err(err)?;
        Ok(Self(path))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone)]
struct Snapshot {
    id: String,
    root: String,
    engine: String,
    versions: BTreeMap<String, String>,
    external: Vec<PathBuf>,
    maven: Vec<Value>,
}
struct Control {
    id: String,
    cancel: AtomicBool,
    done: AtomicBool,
    debug: bool,
    attaching: bool,
    exception_mode: Mutex<String>,
    points: Mutex<String>,
    input: Mutex<Option<mpsc::SyncSender<String>>>,
    notify: Emit,
}
impl Control {
    fn event(&self, mut event: Value) {
        event["id"] = json!(self.id);
        if !(self.notify)(event) {
            self.cancel.store(true, Ordering::Release)
        }
    }
    fn log(&self, text: impl AsRef<str>) {
        self.event(json!({"event":"output","text":text.as_ref()}))
    }
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }
    fn request(&self, a: &Value) -> Reply {
        if field(a, "id")? != self.id || self.done.load(Ordering::Acquire) {
            return Err("This JVM session has ended.".into());
        }
        let op = field(a, "command")?;
        if op == "stop" {
            self.cancel.store(true, Ordering::Release);
            return Ok(Value::Null);
        }
        let value = match op {
            "breakpoints" if self.debug => {
                let value = points(a)?;
                *self.points.lock().unwrap() = value.clone();
                value
            }
            "input" if !self.attaching => {
                let s = field(a, "text")?;
                if s.len() > 65536 {
                    return Err("Send at most 64 KB of input.".into());
                }
                if self.debug {
                    format!("input\t{}\n", B64.encode(s))
                } else {
                    s.to_owned()
                }
            }
            "evaluate" if self.debug => evaluate_message(a)?,
            "pause" if self.debug => "pause\n".into(),
            "thread" if self.debug => thread_message(a)?,
            "exceptions" if self.debug => {
                let mode = exception_mode(a, "mode")?;
                *self.exception_mode.lock().unwrap() = mode.into();
                format!("exceptions\t{mode}\n")
            }
            "runToCursor" if self.debug => format!("runToCursor\t{}\n", location(a)?),
            "stepInto" | "stepOut" | "stepOver" | "resume" if self.debug => format!("{op}\n"),
            _ => return Err("This program cannot accept that debugger action.".into()),
        };
        let input = self.input.lock().unwrap();
        if let Some(tx) = input.as_ref() {
            tx.try_send(value)
                .map_err(|_| "JVM input is busy. Try again.")?
        } else if !matches!(op, "breakpoints" | "exceptions") {
            return Err("Wait for the JVM program to start.".into());
        }
        Ok(Value::Null)
    }
}
pub struct Jvm {
    data: PathBuf,
    notify: Emit,
    trusted: Option<PathBuf>,
    tools: Tools,
    analysis: Option<analysis::Queue>,
    active: Option<Arc<Control>>,
    snapshot: Arc<Mutex<Option<Snapshot>>>,
}
impl Jvm {
    pub fn new(data: PathBuf, send: impl Fn(Value) -> bool + Send + Sync + 'static) -> Self {
        Self {
            data,
            notify: Arc::new(send),
            trusted: None,
            tools: Tools::detect(),
            analysis: None,
            active: None,
            snapshot: Arc::new(Mutex::new(None)),
        }
    }
    pub fn reset(&mut self) {
        if let Some(current) = self.active.take() {
            current.cancel.store(true, Ordering::Release)
        }
        self.analysis = None;
        self.trusted = None;
        self.snapshot = Arc::new(Mutex::new(None))
    }
    pub fn handle(
        &mut self,
        op: &str,
        a: Value,
        project: Option<&Workspace>,
        consent: impl FnOnce(&str) -> bool,
    ) -> Reply {
        match op {
            "jvmTools" => return Ok(self.tools.available()),
            "jvmCommand" => {
                return self
                    .active
                    .as_ref()
                    .ok_or("No active JVM program.")?
                    .request(&a)
            }
            "jvmStart" => {}
            _ => return Err("Unknown JVM request.".into()),
        }
        if self
            .active
            .as_ref()
            .is_some_and(|c| !c.done.load(Ordering::Acquire))
        {
            return Err("Stop the current JVM program first.".into());
        }
        let id = field(&a, "id")?.to_owned();
        let root = field(&a, "root")?.to_owned();
        let action = field(&a, "action")?;
        let engine = field(&a, "engine")?;
        if id.is_empty()
            || id.len() > 100
            || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            || !matches!(
                action,
                "check"
                    | "build"
                    | "test"
                    | "debug"
                    | "run"
                    | "sync"
                    | "verify"
                    | "tasks"
                    | "gradle"
                    | "maven"
            )
            || !matches!(engine, "javac" | "kotlinc" | "gradle" | "maven")
        {
            return Err("Invalid JVM launch configuration.".into());
        }
        if !a["profileSeconds"].is_null()
            && (action != "run" || !matches!(a["profileSeconds"].as_u64(), Some(3 | 10 | 30 | 60)))
        {
            return Err("Select a 3, 10, 30 or 60 second JVM run.".into());
        }
        let paths = strings(&a["paths"], 50000)?;
        let unique: HashSet<_> = paths.iter().map(|p| p.to_lowercase()).collect();
        let partial = a["partialIndex"] == true;
        if paths.is_empty()
            || unique.len() != paths.len()
            || !paths.iter().all(|p| build_path(p))
            || (partial
                && (root.is_empty() || !matches!(engine, "gradle" | "maven") || action == "verify"))
        {
            return Err("Choose up to 50,000 distinct JVM sources in the open project.".into());
        }
        let file_count = a["files"].as_object().map_or(0, |f| f.len());
        if file_count != if root.is_empty() { paths.len() } else { 0 } {
            return Err("Source list changed. Refresh this project.".into());
        }
        let ws = if root.is_empty() {
            None
        } else {
            let ws = project.ok_or("Open the project folder before building.")?;
            ws.verify(&a)?;
            Some(Workspace::open(ws.root(), false, &self.data)?)
        };
        let attaching = !a["attachPort"].is_null();
        if attaching
            && (root.is_empty()
                || !matches!(a["attachPort"].as_u64(), Some(1..=65535))
                || action != "debug"
                || engine != "javac"
                || partial)
        {
            return Err("Choose a local JVM port (1–65535) and an open project folder.".into());
        }
        let mode = if a["exceptions"].is_null() {
            "uncaught"
        } else {
            exception_mode(&a, "exceptions")?
        };
        let control = Arc::new(Control {
            id,
            cancel: AtomicBool::new(false),
            done: AtomicBool::new(false),
            debug: action == "debug",
            attaching,
            exception_mode: Mutex::new(mode.into()),
            points: Mutex::new(points(&a)?),
            input: Mutex::new(None),
            notify: self.notify.clone(),
        });
        if root.is_empty() || self.trusted.as_deref() != Some(Path::new(&root)) {
            let title = if root.is_empty() {
                "this in-memory project"
            } else {
                &root
            };
            if !consent(title) {
                return Err("JVM execution was declined. Editing stays available.".into());
            }
            if !root.is_empty() {
                self.trusted = Some(PathBuf::from(&root));
            }
        }
        if action == "sync" {
            self.analysis = None;
            *self.snapshot.lock().unwrap() = None;
        }
        let mut job = Job {
            a,
            paths,
            ws,
            tools: self.tools.clone(),
            data: self.data.clone(),
            control: control.clone(),
            snapshot: self.snapshot.clone(),
        };
        thread::Builder::new()
            .name("Impulse JVM".into())
            .spawn(move || {
                let result = job.build();
                let cancelled = job.control.cancelled();
                let (code, message) = if cancelled {
                    (130, "Stopped.".to_owned())
                } else {
                    match result {
                        Ok(status) => (status, String::new()),
                        Err(reason) => (1, reason),
                    }
                };
                job.control.done.store(true, Ordering::Release);
                job.control
                    .event(json!({"event":"end","code":code,"message":message}))
            })
            .map_err(err)?;
        self.active = Some(control);
        Ok(json!(true))
    }
}
impl Drop for Jvm {
    fn drop(&mut self) {
        self.reset()
    }
}
struct Job {
    a: Value,
    paths: Vec<String>,
    ws: Option<Workspace>,
    tools: Tools,
    data: PathBuf,
    control: Arc<Control>,
    snapshot: Arc<Mutex<Option<Snapshot>>>,
}

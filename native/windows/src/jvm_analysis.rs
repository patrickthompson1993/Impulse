// SPDX-License-Identifier: Apache-2.0
//! Compiler sessions are scoped to one trusted, successful project sync.
//! UI files stay responsive while javac or Kotlin analyzes an unsaved edit.
use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Stdio},
    time::{Duration, Instant},
};

const FILE_LIMIT: usize = 2 * 1024 * 1024;
const PROJECT_LIMIT: usize = 16 * 1024 * 1024;
const ANSWER_LIMIT: u64 = 4 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(50);
type Callback = Box<dyn FnOnce(Reply) + Send>;
struct Request {
    args: Value,
    respond: Callback,
}
pub(super) struct Queue {
    base: String,
    sender: mpsc::SyncSender<Request>,
    closed: Arc<AtomicBool>,
}
impl Drop for Queue {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release)
    }
}
impl Jvm {
    pub fn inspect(
        &mut self,
        a: Value,
        project: Option<&Workspace>,
        reply: impl FnOnce(Reply) + Send + 'static,
    ) {
        let action = a["action"].as_str().unwrap_or("");
        if action == "close" {
            self.analysis = None;
            return reply(Ok(json!({})));
        }
        let snap = {
            let locked = self.snapshot.lock().unwrap();
            let Some(snap) = locked
                .as_ref()
                .filter(|s| a["baseId"] == s.id && a["root"] == s.root)
            else {
                return reply(Err(
                    "Sync the project again to start live compiler analysis.".into(),
                ));
            };
            if !snap.root.is_empty()
                && (self.trusted.as_deref() != Some(Path::new(&snap.root))
                    || !project.is_some_and(|ws| ws.verify(&a).is_ok()))
            {
                return reply(Err(
                    "The active project changed. Reopen the trusted folder.".into(),
                ));
            }
            if snap.versions.keys().filter(|p| code(p)).count() > 4096 {
                return reply(Err(
                    "Live compiler sessions support up to 4,096 Java and Kotlin files.".into(),
                ));
            }
            if self.analysis.as_ref().is_some_and(|q| q.base == snap.id) {
                None
            } else {
                Some(snap.clone())
            }
        };
        if let Some(snapshot) = snap {
            let base = snapshot.id.clone();
            let (sender, requests) = mpsc::sync_channel::<Request>(4);
            let closed = Arc::new(AtomicBool::new(false));
            let stop = closed.clone();
            let toolchain = self.tools.clone();
            let data = self.data.clone();
            let runner = thread::Builder::new()
                .name("Impulse live compiler".into())
                .spawn(move || {
                    let mut state = State {
                        toolchain,
                        data,
                        snapshot,
                        process: None,
                        sizes: BTreeMap::new(),
                        sequence: 0,
                    };
                    for Request { args, respond } in requests {
                        let mut result = state.serve(args, &stop);
                        if stop.load(Ordering::Acquire) {
                            result = Err("Live compiler session ended.".into())
                        }
                        if result.is_err() {
                            state.process = None
                        }
                        respond(result)
                    }
                });
            if let Err(e) = runner {
                return reply(Err(err(e)));
            }
            self.analysis = Some(Queue {
                base,
                sender,
                closed,
            });
        }
        let request = Request {
            args: a,
            respond: Box::new(reply),
        };
        if let Err(e) = self.analysis.as_ref().unwrap().sender.try_send(request) {
            let (busy, item) = match e {
                mpsc::TrySendError::Full(r) => (true, r),
                mpsc::TrySendError::Disconnected(r) => (false, r),
            };
            if !busy {
                self.analysis = None
            }
            (item.respond)(Err(
                "Live compiler is busy. Retry the most recent change.".into()
            ));
        }
    }
}
struct State {
    toolchain: Tools,
    data: PathBuf,
    snapshot: Snapshot,
    process: Option<Compiler>,
    sizes: BTreeMap<String, usize>,
    sequence: u64,
}
impl State {
    fn serve(&mut self, a: Value, closed: &AtomicBool) -> Reply {
        if closed.load(Ordering::Acquire) {
            return Err("Live compiler session ended.".into());
        }
        let seq = a["sequence"].as_u64().ok_or("Missing compiler sequence.")?;
        let action = field(&a, "action")?;
        let path = field(&a, "path")?;
        let cursor = a["cursor"].as_u64().ok_or("Missing caret position.")?;
        let changes = a["changes"]
            .as_object()
            .ok_or("Send changed sources as text.")?;
        let candidate = if action == "preview" {
            field(&a, "candidate")?
        } else {
            ""
        };
        let allowed = |path: &str| code(path) && self.snapshot.versions.contains_key(path);
        if !matches!(action, "analyze" | "complete" | "definition" | "preview")
            || !allowed(path)
            || cursor > FILE_LIMIT as u64
            || candidate.len() > FILE_LIMIT
            || changes
                .iter()
                .any(|(p, s)| !allowed(p) || !s.as_str().is_some_and(|t| t.len() <= FILE_LIMIT))
        {
            return Err("Use synced Java and Kotlin files of at most 2 MB each.".into());
        }
        if seq == 0 {
            if changes.len() != self.snapshot.versions.keys().filter(|p| code(p)).count() {
                return Err("Start live analysis with all synced source files.".into());
            }
            self.process = None;
            self.sizes.clear()
        } else if self.sequence != seq || self.process.as_mut().is_none_or(|p| !p.running()) {
            return Ok(json!({"seed":true}));
        }
        for (path, text) in changes {
            self.sizes
                .insert(path.clone(), text.as_str().unwrap().len());
        }
        if self.sizes.values().sum::<usize>() > PROJECT_LIMIT {
            return Err("Use up to 16 MB of source for live analysis.".into());
        }
        let mut message = format!(
            "{action}\t{}\t{cursor}\t{}\t{}\n",
            B64.encode(path),
            changes.len(),
            B64.encode(candidate)
        );
        for (name, text) in changes {
            B64.encode_string(name, &mut message);
            message.push('\t');
            B64.encode_string(text.as_str().unwrap(), &mut message);
            message.push('\n')
        }
        if self.process.is_none() {
            self.process = Some(Compiler::start(
                &self.toolchain,
                &self.data,
                &self.snapshot,
                closed,
            )?)
        }
        let mut output = self.process.as_mut().unwrap().exchange(message, closed)?;
        self.sequence = seq + 1;
        output["sequence"] = json!(self.sequence);
        Ok(output)
    }
}
struct Process {
    child: Child,
    _tree: run::tree::Tree,
}
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Process {
    fn start(command: &mut Command, dir: &Path, service: bool) -> ResultOf<Self> {
        command
            .current_dir(dir)
            .stderr(Stdio::null())
            .stdin(if service {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(if service {
                Stdio::piped()
            } else {
                Stdio::null()
            });
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command.spawn().map_err(err)?;
        let tree = match run::tree::Tree::attach(&child) {
            Ok(v) => v,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        Ok(Self { child, _tree: tree })
    }
}

struct Compiler {
    process: Process,
    input: mpsc::SyncSender<String>,
    output: mpsc::Receiver<Reply>,
    _dir: Scratch,
}
fn progress(start: Instant, closed: &AtomicBool) -> ResultOf<()> {
    if closed.load(Ordering::Acquire) {
        return Err("Live compiler session ended.".into());
    }
    if start.elapsed() > TIMEOUT {
        return Err("Live compiler exceeded 50 seconds. Try a smaller project.".into());
    }
    Ok(())
}
impl Compiler {
    fn start(tools: &Tools, data: &Path, snap: &Snapshot, closed: &AtomicBool) -> ResultOf<Self> {
        let dir = Scratch::create(data)?;
        let bin = dir.0.join("tools");
        fs::create_dir(&bin).map_err(err)?;
        let excluded: HashSet<_> = snap
            .maven
            .iter()
            .flat_map(|m| {
                ["output", "testOutput"]
                    .into_iter()
                    .filter_map(|k| m[k].as_str().map(Path::new))
            })
            .collect();
        let mut deps: Vec<_> = snap
            .external
            .iter()
            .filter(|p| {
                p.is_absolute()
                    && !excluded.contains(p.as_path())
                    && p.exists()
                    && (snap.root.is_empty()
                        || !p.starts_with(&snap.root)
                        || p.extension().is_some_and(|e| e == "jar"))
            })
            .cloned()
            .collect();
        let mut classpath = vec![bin.clone()];
        if snap.versions.keys().any(|p| p.ends_with(".kt")) {
            let lib = tools
                .kotlin
                .as_ref()
                .ok_or("Set KOTLIN_HOME for Kotlin analysis.")?
                .join("lib");
            for name in [
                "kotlin-stdlib.jar",
                "kotlin-stdlib-jdk7.jar",
                "kotlin-stdlib-jdk8.jar",
                "kotlin-reflect.jar",
            ] {
                let file = lib.join(name);
                if file.is_file() && !deps.contains(&file) {
                    deps.push(file)
                }
            }
            let source = dir.0.join("ImpulseKotlin.java");
            fs::write(&source, include_bytes!("../../ide/ImpulseKotlin.java")).map_err(err)?;
            classpath.push(lib.join("*"));
            let mut compiler = tools.command("javac")?;
            compiler
                .args(["-proc:none", "-encoding", "UTF-8", "-cp"])
                .arg(lib.join("*"))
                .arg("-d")
                .arg(&bin)
                .arg(&source);
            let mut process = Process::start(&mut compiler, &dir.0, false)?;
            let start = Instant::now();
            loop {
                progress(start, closed)?;
                if let Some(exit) = process.child.try_wait().map_err(err)? {
                    if !exit.success() {
                        return Err(
                            "Check that your JDK 21 and Kotlin compiler SDK are compatible.".into(),
                        );
                    }
                    break;
                }
                thread::sleep(Duration::from_millis(20))
            }
        }
        fs::write(
            dir.0.join("classpath.txt"),
            env::join_paths(deps)
                .map_err(err)?
                .to_str()
                .ok_or("Unsupported classpath.")?,
        )
        .map_err(err)?;
        let source = dir.0.join("ImpulseAnalysis.java");
        fs::write(&source, include_bytes!("../../ide/ImpulseAnalysis.java")).map_err(err)?;
        let mut cmd = tools.command("java")?;
        cmd.args(["--add-modules", "jdk.compiler", "-Xmx768m", "-cp"])
            .arg(env::join_paths(classpath).map_err(err)?)
            .arg(&source)
            .arg(&dir.0);
        let mut process = Process::start(&mut cmd, &dir.0, true)?;
        let mut write = process.child.stdin.take().unwrap();
        let mut read = BufReader::new(process.child.stdout.take().unwrap());
        let (input, incoming) = mpsc::sync_channel::<String>(1);
        let (outgoing, output) = mpsc::sync_channel(1);
        // Pipe reads and writes both run behind a deadline. A dead compiler
        // must never block file saves, project changes or shutdown.
        thread::spawn(move || {
            for message in incoming {
                let result = (|| {
                    write.write_all(message.as_bytes()).map_err(err)?;
                    write.flush().map_err(err)?;
                    let mut raw = Vec::new();
                    (&mut read)
                        .take(ANSWER_LIMIT + 1)
                        .read_until(b'\n', &mut raw)
                        .map_err(err)?;
                    if raw.len() as u64 > ANSWER_LIMIT || !raw.ends_with(b"\n") {
                        return Err("Incomplete or oversized compiler response. Check the JDK and Kotlin SDK.".into());
                    }
                    let reply: Value = serde_json::from_slice(&raw).map_err(err)?;
                    if let Some(error) = reply["error"].as_str() {
                        return Err(error.to_owned());
                    }
                    if !reply.is_object() {
                        return Err("Invalid compiler response.".into());
                    }
                    Ok(reply)
                })();
                if outgoing.send(result).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            process,
            input,
            output,
            _dir: dir,
        })
    }
    fn running(&mut self) -> bool {
        matches!(self.process.child.try_wait(), Ok(None))
    }
    fn exchange(&mut self, message: String, closed: &AtomicBool) -> Reply {
        let start = Instant::now();
        self.input
            .try_send(message)
            .map_err(|_| "Live compiler stopped.")?;
        loop {
            progress(start, closed)?;
            match self.output.recv_timeout(Duration::from_millis(20)) {
                Ok(value) => return value,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("Live compiler exited.".into())
                }
                _ => {}
            }
        }
    }
}

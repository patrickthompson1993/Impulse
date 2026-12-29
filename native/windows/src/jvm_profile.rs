// SPDX-License-Identifier: Apache-2.0
//! Record application events only. Project sources and classpaths are never
//! used to load the separate, bundled report reader.
use super::{
    builder::{create, metadata},
    run::Mode,
    *,
};
use std::{
    io::{Read, Write},
    time::{Duration, Instant},
};

pub(super) const LIMIT_REACHED: i32 = -101;
const REPORT_LIMIT: u64 = 4 * 1024 * 1024;
const RECORDING_LIMIT: u64 = 96 * 1024 * 1024;
const SETTINGS: &[u8] = include_bytes!("../../ide/ImpulseProfile.jfc");
fn config(folder: &Path) -> ResultOf<PathBuf> {
    if folder.to_string_lossy().contains([',', '\n', '\r', '"']) {
        return Err(
            "Use a temporary directory without commas, quotes or line breaks for Flight Recorder."
                .into(),
        );
    }
    let settings = folder.join("settings.jfc");
    create(&settings, SETTINGS)?;
    Ok(settings)
}
pub(super) fn flags(folder: &Path, seconds: u64) -> ResultOf<[String; 3]> {
    let settings = config(folder)?;
    let recording = folder.join("sample.jfr");
    Ok(["-Xlog:jfr+startup=off".to_owned(),
        format!("-XX:FlightRecorderOptions=stackdepth=96,repository={}",folder.display()),
        format!("-XX:StartFlightRecording=name=Impulse,settings={},filename={},dumponexit=true,duration={seconds}s,maxsize=64m",settings.display(),recording.display())])
}
fn check_size(file: &Path, limit: u64) -> ResultOf<()> {
    let meta = fs::symlink_metadata(file)
        .map_err(|_| "No recording was produced. Check the JDK version and program output.")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > limit {
        return Err("Recording is empty, linked or too large. Try a shorter recording.".into());
    }
    Ok(())
}
impl Job {
    pub(super) fn record(
        &self,
        cwd: &Path,
        folder: &Path,
        cmd: &mut Command,
        main: &str,
        seconds: u64,
    ) -> ResultOf<i32> {
        self.control
            .log(format!("Profiling {main} for up to {seconds} seconds…\n"));
        let start = Instant::now();
        let code = self.run(cmd, cwd, Mode::Recording(seconds))?;
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        if self.control.cancelled() {
            return Ok(130);
        }
        let limited = code == LIMIT_REACHED;
        if limited {
            self.control
                .log("Profiling interval complete. Stopped the launched program.\n");
        }
        self.control.log("Reading Flight Recorder samples…\n");
        let mut report = self.read_samples(folder, &folder.join("sample.jfr"), false)?;
        report["entry"] = json!(main);
        report["wallMs"] = json!(elapsed);
        report["limitSeconds"] = json!(seconds);
        report["limited"] = json!(limited);
        let message=format!("Captured {} execution samples, {} allocation samples and {} thread waits. Open Profiler to explore.\n",report["samples"],report["allocationEvents"],report["waits"].as_array().map_or(0,Vec::len));
        self.control
            .event(json!({"event":"profile","report":report}));
        self.control.log(message);
        Ok(if limited { 0 } else { code })
    }
    fn read_samples(&self, folder: &Path, recording: &Path, imported: bool) -> Reply {
        check_size(recording, RECORDING_LIMIT)?;
        let reader = folder.join("ImpulseProfile.java");
        let file = folder.join("report.json");
        create(&reader, include_bytes!("../../ide/ImpulseProfile.java"))?;
        let mut cmd = self.tools.command("java")?;
        cmd.args(["--add-modules", "jdk.jfr", "-Xmx256m", "-cp"])
            .arg(folder)
            .arg(&reader)
            .arg(recording)
            .arg(&file);
        if imported {
            cmd.arg("--import");
        }
        if self.run(&mut cmd, folder, Mode::Tool(60, 0))? != 0 || self.control.cancelled() {
            return Err(
                "Could not read the recording. Use JDK 21 or newer and retry a shorter run.".into(),
            );
        }
        let report = metadata(&file, REPORT_LIMIT)?;
        if report["format"] != "impulse.jfr.1" {
            return Err("Unsupported recording version.".into());
        }
        Ok(report)
    }
}

#[test]
fn shared_recording_policy() {
    // Both desktop hosts must collect the same bounded set of event types.
    let swift = include_str!("../../ide/Profiler.swift")
        .split("static let settings = \"\"\"\n")
        .nth(1)
        .unwrap()
        .split("\n    \"\"\"")
        .next()
        .unwrap();
    let plain = swift
        .lines()
        .map(|l| l.strip_prefix("    ").unwrap_or(l))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(plain, std::str::from_utf8(SETTINGS).unwrap().trim_end());
    assert!(!plain.contains("EnvironmentVariable"));
    assert!(!plain.contains("SystemProperty"));
}

// Desktop-only external profiling. The page supplies neither a file path nor
// a process id. Only the result of an OS picker crosses this boundary.
const HEAP_LIMIT: u64 = 256 * 1024 * 1024;
const CHANGED: &str = "That Java process ended or changed. Choose a running JVM again.";
const CANCELLED: &str = "Profiling cancelled.";
#[derive(Clone, Debug)]
pub(crate) struct Target {
    pub pid: u32,
    pub name: String,
    stamp: u64,
}
pub(crate) struct Profiles {
    data: PathBuf,
    active: Option<Arc<Control>>,
}
impl Profiles {
    pub fn new(data: PathBuf) -> Self {
        Self { data, active: None }
    }
    pub fn reset(&mut self) {
        if let Some(previous) = self.active.take() {
            previous.cancel.store(true, Ordering::Release);
        }
    }
    pub fn request(
        &mut self,
        a: Value,
        chosen: Option<PathBuf>,
        select: impl FnOnce(Vec<Target>, u64) -> Option<Target> + Send + 'static,
        reply: impl FnOnce(Reply) + Send + 'static,
    ) {
        let (id, action, seconds) = match validate(&a) {
            Ok(ok) => ok,
            Err(e) => return reply(Err(e)),
        };
        if action == "cancel" {
            if let Some(active) = self.active.as_ref().filter(|op| op.id == id) {
                active.cancel.store(true, Ordering::Release)
            }
            return reply(Ok(Value::Null));
        }
        if self
            .active
            .as_ref()
            .is_some_and(|active| !active.done.load(Ordering::Acquire))
        {
            return reply(Err(
                "Finish the current recording or cancel it first.".into()
            ));
        }
        if matches!(action, "heap" | "open") && chosen.is_none() {
            return reply(Ok(Value::Null));
        }
        let job = private_job(self.data.clone(), id);
        self.active = Some(job.control.clone());
        let action = action.to_owned();
        thread::spawn(move || {
            let run = || -> Reply {
                let scratch = Scratch::create(&job.data)?;
                let dir = &scratch.0;
                match action.as_str() {
                    "open" | "heap" => job.import_profile(
                        dir,
                        chosen.as_deref().ok_or("Choose a recording.")?,
                        action == "heap",
                    ),
                    "attach" | "histogram" => {
                        let available = job.targets(dir)?;
                        if available.is_empty() {
                            return Err("No running Java application owned by this user was found. Start a local application with a JDK, then try again.".into());
                        }
                        job.check_profile()?;
                        let Some(target) = select(available, seconds) else {
                            return Ok(Value::Null);
                        };
                        job.check_profile()?;
                        if seconds == 0 {
                            job.histogram(dir, &target)
                        } else {
                            job.attach_profile(dir, &target, seconds)
                        }
                    }
                    _ => Err("Unsupported profiling operation.".into()),
                }
            };
            let result = run();
            job.control.done.store(true, Ordering::Release);
            reply(if job.control.cancelled() {
                Ok(Value::Null)
            } else {
                result
            })
        });
    }
}
impl Drop for Profiles {
    fn drop(&mut self) {
        self.reset()
    }
}
fn validate(a: &Value) -> ResultOf<(&str, &str, u64)> {
    let action = field(a, "action")?;
    let id = field(a, "session")?;
    let args = a.as_object().ok_or("Expected a profiler request.")?;
    if id.is_empty()
        || id.len() > 128
        || !matches!(action, "heap" | "open" | "histogram" | "cancel" | "attach")
        || args.keys().any(|s| {
            !matches!(s.as_str(), "session" | "action") && !(action == "attach" && s == "seconds")
        })
    {
        return Err("Invalid profiler request. Choose a file or process in Impulse.".into());
    }
    let seconds = a["seconds"].as_u64().unwrap_or(0);
    if action == "attach" && !matches!(seconds, 3 | 10 | 30 | 60) {
        return Err("Choose an available recording duration.".into());
    }
    Ok((id, action, seconds))
}
fn private_job(data: PathBuf, id: &str) -> Job {
    Job {
        data,
        a: Value::Null,
        paths: vec![],
        ws: None,
        tools: Tools::detect(),
        snapshot: Arc::new(Mutex::new(None)),
        control: Arc::new(Control {
            id: id.to_owned(),
            cancel: AtomicBool::new(false),
            done: AtomicBool::new(false),
            debug: false,
            attaching: false,
            exception_mode: Mutex::new(String::new()),
            input: Mutex::new(None),
            points: Mutex::new(String::new()),
            notify: Arc::new(|_| true),
        }),
    }
}

impl Job {
    fn check_profile(&self) -> ResultOf<()> {
        if self.control.cancelled() {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }
    fn import_profile(&self, folder: &Path, original: &Path, heap: bool) -> Reply {
        let (ext, limit, magic, message) = if heap {
            (
                "hprof",
                HEAP_LIMIT,
                &b"JAVA PROFILE 1.0."[..],
                "Choose a complete, uncompressed .hprof file up to 256 MiB.",
            )
        } else {
            (
                "jfr",
                RECORDING_LIMIT,
                &b"FLR\0"[..],
                "Choose a complete .jfr file up to 96 MiB.",
            )
        };
        if !original.is_absolute()
            || !original
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case(ext))
        {
            return Err(message.into());
        }
        #[cfg(windows)]
        crate::workspace::local_drive(original)?;
        let copy = folder.join(format!("input.{ext}"));
        {
            use crate::workspace::pinned;
            #[cfg(windows)]
            let _parents = original
                .parent()
                .ok_or(message)?
                .ancestors()
                .filter(|p| p.parent().is_some())
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .map(|p| pinned(p, true))
                .collect::<ResultOf<Vec<_>>>()?;
            let mut input = pinned(original, false)?;
            let size = input.metadata().map_err(err)?.len();
            if size <= magic.len() as u64 || size > limit {
                return Err(message.into());
            }
            let mut output = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&copy)
                .map_err(err)?;
            let mut bytes = vec![0; 128 * 1024];
            let mut count = 0;
            loop {
                self.check_profile()?;
                let n = input.read(&mut bytes).map_err(err)?;
                if n == 0 {
                    break;
                }
                if count == 0 && !bytes[..n].starts_with(magic) {
                    return Err(message.into());
                }
                count += n as u64;
                if count > size {
                    return Err(message.into());
                }
                output.write_all(&bytes[..n]).map_err(err)?;
            }
            if size != count {
                return Err(message.into());
            }
        }
        if !heap {
            return self.external_samples(folder, &copy, "Imported JFR", 0);
        }
        let reader = folder.join("ImpulseHeap.java");
        let report = folder.join("report.json");
        create(&reader, include_bytes!("../../ide/ImpulseHeap.java"))?;
        let mut cmd = self.tools.command("java")?;
        cmd.args(["-Xmx640m", "-cp"])
            .arg(folder)
            .arg(&reader)
            .arg(&copy)
            .arg(&report);
        if self.run(&mut cmd, folder, Mode::Tool(120, 0))? != 0 {
            return Err("Could not analyze this dump. Use JDK 21 or newer with a complete HPROF 1.0.1 or 1.0.2 file with up to 1.5 million objects and 8 million references.".into());
        }
        let data = metadata(&report, REPORT_LIMIT)?;
        if data["format"] != "impulse.hprof.1" {
            return Err(message.into());
        }
        Ok(data)
    }
    fn external_samples(&self, folder: &Path, file: &Path, label: &str, seconds: u64) -> Reply {
        let mut data = self.read_samples(folder, file, seconds == 0)?;
        data["entry"] = json!(label);
        data["wallMs"] = data["spanMs"].clone();
        data["origin"] = json!(if seconds == 0 { "file" } else { "attached" });
        data["limitSeconds"] = json!(seconds);
        data["limited"] = json!(false);
        Ok(data)
    }
    fn jcmd(
        &self,
        dir: &Path,
        target: Option<&Target>,
        args: &[&str],
        timeout: u64,
        limit: usize,
    ) -> ResultOf<String> {
        self.check_profile()?;
        let mut cmd = self.tools.command("jcmd")?;
        if let Some(t) = target {
            if !t.current() {
                return Err(CHANGED.into());
            }
            cmd.arg(t.pid.to_string());
        }
        cmd.args(args);
        let mut output = Vec::new();
        let status = self.execute(&mut cmd, dir, Mode::Tool(timeout, limit), Some(&mut output))?;
        self.check_profile()?;
        if status != 0 {
            return Err(
                "The JDK declined this request. Check the installed JDK and attach permissions."
                    .into(),
            );
        }
        Ok(String::from_utf8_lossy(&output).into_owned())
    }
    fn targets(&self, dir: &Path) -> ResultOf<Vec<Target>> {
        // Never include command arguments, environment values or jar paths
        // in a selection label or an exported report.
        let list = self.jcmd(dir, None, &["-l"], 8, 2 * 1024 * 1024)?;
        let mut targets = list
            .lines()
            .filter_map(parse_target)
            .filter_map(|(pid, name)| {
                Some(Target {
                    pid,
                    name,
                    stamp: process_stamp(pid)?,
                })
            })
            .take(256)
            .collect::<Vec<_>>();
        targets.sort_by_key(|t| t.pid);
        targets.dedup_by_key(|t| t.pid);
        Ok(targets)
    }
    fn histogram(&self, folder: &Path, t: &Target) -> Reply {
        let table = self.jcmd(
            folder,
            Some(t),
            &["GC.class_histogram", "-all"],
            45,
            16 * 1024 * 1024,
        )?;
        parse_heap(&table, &t.name)
    }
    fn attach_profile(&self, folder: &Path, t: &Target, seconds: u64) -> Reply {
        if !matches!(seconds, 3 | 10 | 30 | 60) {
            return Err("Invalid recording duration.".into());
        }
        let settings = config(folder)?;
        if folder.to_string_lossy().contains(['%', '\'']) {
            return Err(
                "Choose a temporary directory without percent signs or apostrophes.".into(),
            );
        }
        let file = folder.join("external.jfr");
        let key = format!(
            "name=Impulse_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(err)?
                .as_nanos()
        );
        // jcmd parses the command again inside the target JVM. Quotes must
        // survive ProcessBuilder/Command's own argument handling.
        let start = || -> ResultOf<()> {
            let response = self.jcmd(
                folder,
                Some(t),
                &[
                    "JFR.start",
                    &key,
                    &format!("settings=\"{}\"", settings.display()),
                    &format!("duration={seconds}s"),
                    "maxsize=64m",
                    &format!("filename=\"{}\"", file.display()),
                    "dumponexit=true",
                ],
                12,
                128 * 1024,
            )?;
            if !response.contains("Started recording") {
                return Err("Flight Recorder did not start. Check that this JVM supports JFR and has access to the temporary directory.".into());
            }
            let began = Instant::now();
            let (mut last, mut stable) = (0, 0);
            while began.elapsed() < Duration::from_secs(seconds + 8) {
                self.check_profile()?;
                thread::sleep(Duration::from_millis(100));
                match fs::symlink_metadata(&file) {
                    Ok(meta) => {
                        if !meta.is_file() || meta.len() > RECORDING_LIMIT {
                            return Err("Invalid JVM recording.".into());
                        }
                        stable = if last > 0 && last == meta.len() {
                            stable + 1
                        } else {
                            0
                        };
                        last = meta.len();
                        if stable >= 3 {
                            return Ok(());
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound && t.current() => continue,
                    _ => break,
                }
            }
            Err("No complete recording was returned. The target may have exited.".into())
        };
        if let Err(e) = start() {
            // Never stop or interrupt the attached JVM. Stop only this
            // recording by its unique name, even if the caller cancelled.
            if t.current() {
                let cleanup = private_job(self.data.clone(), "cleanup");
                let _ = cleanup.jcmd(folder, Some(t), &["JFR.stop", &key], 6, 128 * 1024);
            }
            return Err(e);
        }
        self.external_samples(folder, &file, &t.name, seconds)
    }
}
fn parse_target(description: &str) -> Option<(u32, String)> {
    let mut words = description.split_whitespace();
    let pid = words.next()?.parse::<u32>().ok().filter(|p| *p > 0)?;
    let raw = words.next()?;
    if raw.starts_with("jdk.jcmd/")
        || raw.starts_with("sun.tools.jps.")
        || raw.starts_with("sun.tools.jcmd.")
    {
        return None;
    }
    let last = raw.rsplit(['\\', '/']).next().unwrap_or("");
    let name = if !last.is_empty()
        && last.len() <= 160
        && last
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '$'))
        && (!raw.contains(['\\', '/'])
            || last.ends_with(".jar")
            || last.ends_with(".java")
            || raw.starts_with("jdk."))
    {
        last.to_owned()
    } else {
        "Java application".to_owned()
    };
    Some((pid, name))
}

impl Target {
    fn current(&self) -> bool {
        process_stamp(self.pid) == Some(self.stamp)
    }
}
#[cfg(windows)]
fn process_stamp(pid: u32) -> Option<u64> {
    use windows::{
        core::PWSTR,
        Win32::{Foundation::*, Security::*, System::Threading::*},
    };
    struct Owned(HANDLE);
    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
    // TOKEN_USER followed by the SID. The pointer returned by Windows is
    // valid only while the storage is alive and at the same address.
    unsafe fn sid(process: HANDLE, storage: &mut [usize; 128]) -> Option<PSID> {
        let mut handle = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut handle).ok()?;
        let token = Owned(handle);
        let mut n = 0;
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(storage.as_mut_ptr().cast()),
            std::mem::size_of_val(storage) as u32,
            &mut n,
        )
        .ok()?;
        Some((*storage.as_ptr().cast::<TOKEN_USER>()).User.Sid)
    }
    unsafe {
        let process = Owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let mut us = [0usize; 128];
        let mut other = [0usize; 128];
        EqualSid(
            sid(GetCurrentProcess(), &mut us)?,
            sid(process.0, &mut other)?,
        )
        .ok()?;
        let mut path = vec![0u16; 32768];
        let mut n = path.len() as u32;
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_FORMAT(0),
            PWSTR(path.as_mut_ptr()),
            &mut n,
        )
        .ok()?;
        let image = String::from_utf16(&path[..n as usize]).ok()?;
        if !matches!(
            Path::new(&image)
                .file_name()?
                .to_str()?
                .to_ascii_lowercase()
                .as_str(),
            "java.exe" | "javaw.exe"
        ) {
            return None;
        }
        let (mut creation, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        GetProcessTimes(process.0, &mut creation, &mut exit, &mut kernel, &mut user).ok()?;
        if exit.dwLowDateTime != 0 || exit.dwHighDateTime != 0 {
            return None;
        }
        Some(((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
    }
}
// The transport fixture has no desktop chooser. Tests opt in only the actual
// JVM child they created, never an arbitrary process on a developer machine.
#[cfg(all(not(windows), test))]
static TEST_TARGET: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
#[cfg(not(windows))]
fn process_stamp(_pid: u32) -> Option<u64> {
    #[cfg(test)]
    if _pid != 0 && TEST_TARGET.load(Ordering::Acquire) == _pid {
        return Some(1);
    }
    None
}
fn class_name(s: &str) -> &str {
    let main = s.strip_suffix(';').unwrap_or(s);
    if let Some((base, hex)) = main.rsplit_once("0x") {
        if (8..=16).contains(&hex.len())
            && hex.bytes().all(|b| b.is_ascii_hexdigit())
            && base.ends_with(['.', '+', '/'])
        {
            return &base[..base.len() - 1];
        }
    }
    s
}
fn parse_heap(text: &str, label: &str) -> Reply {
    const INVALID: &str = "The JVM did not return a complete class histogram.";
    const SAFE: u64 = 9_007_199_254_740_991;
    let mut counts = BTreeMap::<String, (u64, u64)>::new();
    let (mut total, mut bytes, mut complete) = (0u64, 0u64, false);
    for line in text.lines() {
        let mut col = line.split_whitespace();
        let Some(tag) = col.next() else { continue };
        if tag == "Total" {
            complete = col.next().and_then(|s| s.parse().ok()) == Some(total)
                && col.next().and_then(|s| s.parse().ok()) == Some(bytes)
                && col.next().is_none();
            break;
        }
        if tag
            .strip_suffix(':')
            .and_then(|s| s.parse::<u64>().ok())
            .is_none()
        {
            continue;
        }
        if col.clone().next().is_none() {
            continue;
        } // jcmd's PID-only header
        let count = col
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or(INVALID)?;
        let size = col
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or(INVALID)?;
        let name = col.next().ok_or(INVALID)?;
        if count == 0
            || count > SAFE - total
            || size > SAFE - bytes
            || name.len() > 2048
            || name.chars().any(char::is_control)
        {
            return Err(INVALID.into());
        }
        let clean = class_name(name);
        let mut key = clean.to_owned();
        if name.ends_with(';') && !clean.ends_with(';') {
            key.push(';')
        }
        if key.is_empty() {
            return Err(INVALID.into());
        }
        total += count;
        bytes += size;
        let entry = counts.entry(key).or_default();
        entry.0 += count;
        entry.1 += size;
    }
    if !complete || total == 0 {
        return Err(INVALID.into());
    }
    let mut ordered = counts.into_iter().collect::<Vec<_>>();
    ordered.sort_unstable_by(|a, b| b.1 .1.cmp(&a.1 .1).then_with(|| a.0.cmp(&b.0)));
    let mut classes = vec![];
    let mut space = 3 * 1024 * 1024usize;
    for (name, (count, size)) in ordered.iter().take(16_000) {
        let cost = name.len() * 2 + 64;
        if cost > space {
            break;
        }
        space -= cost;
        classes.push(json!([name, count, size]));
    }
    Ok(
        json!({"format":"impulse.heap.1","entry":label,"instances":total,"bytes":bytes,"classCount":ordered.len(),"classes":classes}),
    )
}

#[cfg(test)]
mod checks {
    use super::*;
    #[test]
    fn privacy_and_protocol() {
        for request in [
            json!({"action":"attach","session":"t","pid":1,"seconds":3}),
            json!({"action":"attach","session":"t","seconds":1}),
            json!({"action":"open","session":"t","path":"open.jfr"}),
            json!({"action":"heap","session":"t","seconds":3}),
            json!({"action":"cancel","session":""}),
            json!({"action":"histogram","session":"t","pid":12}),
        ] {
            assert!(validate(&request).is_err());
        }
        assert_eq!(
            parse_target("120 demo.app.Entry --cookie secret")
                .unwrap()
                .1,
            "demo.app.Entry"
        );
        assert_eq!(
            parse_target(r"121 C:\app\lib.jar --password value")
                .unwrap()
                .1,
            "lib.jar"
        );
        assert_eq!(
            parse_target("122 /private/path with spaces/app.jar key")
                .unwrap()
                .1,
            "Java application"
        );
        assert!(parse_target("123 jdk.jcmd/sun.tools.jcmd.JCmd -l").is_none());
        assert!(parse_target("0 java").is_none());
        let rows="77:\n1: 20 200 demo.X+0xabcdeabcde\n2: 12 120 demo.X/0x01234567\n3: 3 100 [Lhidden.S/0xabcdef12;\nTotal 35 420\n";
        let report = parse_heap(rows, "target").unwrap();
        assert_eq!(
            report["classes"],
            json!([["demo.X", 32, 320], ["[Lhidden.S;", 3, 100]])
        );
        assert!(parse_heap(&rows.replace("Total 35", "Total 99"), "target").is_err());
        assert!(parse_heap(&rows.replace("Total 35 420", ""), "target").is_err());
        assert!(parse_heap(&rows.replace("20 200", "20 9999999999999999999"), "target").is_err());
        let home = Scratch::create(&env::temp_dir()).unwrap();
        let mut supervisor = Profiles::new(home.0.clone());
        let done = |result: Reply| assert_eq!(result.unwrap(), Value::Null);
        supervisor.request(
            json!({"action":"open","session":"new"}),
            None,
            |_, _| panic!(),
            done,
        );
        supervisor.request(
            json!({"action":"cancel","session":"unrelated"}),
            None,
            |_, _| panic!(),
            done,
        );
        let input = home.0.join("bad.jfr");
        fs::write(&input, b"not a JFR recording").unwrap();
        let job = private_job(home.0.clone(), "file");
        assert!(job.import_profile(&home.0, &input, false).is_err());
        let large = home.0.join("long.hprof");
        fs::File::create(&large)
            .unwrap()
            .set_len(HEAP_LIMIT + 1)
            .unwrap();
        assert!(job.import_profile(&home.0, &large, true).is_err());
    }
    struct Fixture(std::process::Child);
    impl Drop for Fixture {
        fn drop(&mut self) {
            #[cfg(not(windows))]
            TEST_TARGET.store(0, Ordering::Release);
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    #[test]
    #[ignore = "Requires a full JDK 21 with jcmd. Uses only the fixture’s own JVM."]
    fn external_recordings() {
        let home = Scratch::create(&env::temp_dir()).unwrap();
        let root = home.0.join("Application Profiles");
        fs::create_dir(&root).unwrap();
        let job = private_job(root.clone(), "profile");
        let java = br#"public class Fixture {
          static class Kept { final byte[] marker=new byte[57]; }
          static Kept[] kept=new Kept[2048];
          static volatile double value;
          public static void main(String[] args)throws Exception {
            for (int i=0;i<kept.length;++i)kept[i]=new Kept();
            java.nio.file.Files.createFile(java.nio.file.Paths.get("ready"));
            long start=System.nanoTime();
            while(System.nanoTime()-start<60000000000L){
               if(System.nanoTime()-start<6500000000L){
                  for(int j=0;j<100000;j++) value=Math.sin(value+j);
               } else Thread.sleep(5);
            }
          }
        }"#;
        fs::write(root.join("Fixture.java"), java).unwrap();
        assert!(job
            .tools
            .command("javac")
            .unwrap()
            .args(["-proc:none", "Fixture.java"])
            .current_dir(&root)
            .status()
            .unwrap()
            .success());
        let mut child = Fixture(
            job.tools
                .command("java")
                .unwrap()
                .args([
                    "-Xmx80m",
                    "-cp",
                    ".",
                    "Fixture",
                    "--secret",
                    "private-argument",
                ])
                .current_dir(&root)
                .spawn()
                .unwrap(),
        );
        let pid = child.0.id();
        #[cfg(not(windows))]
        TEST_TARGET.store(pid, Ordering::Release);
        for _ in 0..160 {
            if root.join("ready").exists() {
                break;
            }
            thread::sleep(Duration::from_millis(50))
        }
        assert!(root.join("ready").exists());
        let target = job
            .targets(&root)
            .unwrap()
            .into_iter()
            .find(|t| t.pid == pid)
            .unwrap();
        assert_eq!(target.name, "Fixture");
        assert!(job
            .histogram(
                &root,
                &Target {
                    stamp: target.stamp + 1,
                    ..target.clone()
                }
            )
            .is_err());
        let hist = job.histogram(&root, &target).unwrap();
        assert!(hist["classes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c[0] == "Fixture$Kept" && c[1] == 2048));
        let dir = Scratch::create(&root).unwrap();
        let report = job.attach_profile(&dir.0, &target, 3).unwrap();
        assert_eq!(report["origin"], "attached");
        assert!(report["samples"].as_u64().unwrap() > 0);
        let imported = job
            .import_profile(
                &Scratch::create(&root).unwrap().0,
                &dir.0.join("external.jfr"),
                false,
            )
            .unwrap();
        assert_eq!(imported["origin"], "file");
        assert_eq!(report["samples"], imported["samples"]);
        let output = job
            .jcmd(
                &root,
                Some(&target),
                &["GC.heap_dump", "fixture.hprof"],
                20,
                8192,
            )
            .unwrap();
        assert!(root.join("fixture.hprof").exists(), "{output}");
        let heap = job
            .import_profile(
                &Scratch::create(&root).unwrap().0,
                &root.join("fixture.hprof"),
                true,
            )
            .unwrap();
        assert_eq!(heap["format"], "impulse.hprof.1");
        for v in [&report, &imported, &hist, &heap] {
            assert!(!v.to_string().contains("private-argument"));
            assert!(!v.to_string().contains(root.to_str().unwrap()));
        }
        assert!(heap.to_string().contains("Fixture$Kept"));
        let mut supervisor = Profiles::new(root.join("Cancels"));
        let (choice, started) = mpsc::channel();
        let (done, ack) = mpsc::channel();
        supervisor.request(
            json!({"action":"attach","session":"abort","seconds":10}),
            None,
            move |items, sec| {
                assert_eq!(sec, 10);
                choice.send(()).unwrap();
                items.into_iter().find(|t| t.pid == pid)
            },
            move |reply| done.send(reply).unwrap(),
        );
        started.recv_timeout(Duration::from_secs(10)).unwrap();
        thread::sleep(Duration::from_millis(1100));
        supervisor.request(
            json!({"action":"cancel","session":"abort"}),
            None,
            |_, _| panic!(),
            |r| assert!(r.is_ok()),
        );
        assert_eq!(
            ack.recv_timeout(Duration::from_secs(12)).unwrap().unwrap(),
            Value::Null
        );
        assert!(child.0.try_wait().unwrap().is_none());
        let check = job
            .jcmd(&root, Some(&target), &["JFR.check"], 12, 131072)
            .unwrap();
        assert!(!check.contains("Impulse_"));
        assert_eq!(fs::read_dir(root.join("Cancels")).unwrap().count(), 0);
        println!("JDK read {} CPU samples, replayed .jfr, counted 2048 retained fixtures, checked HPROF and cancelled without ending the target",report["samples"]);
    }
}

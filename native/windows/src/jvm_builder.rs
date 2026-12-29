// SPDX-License-Identifier: Apache-2.0
//! Build a validated source set, pass an exact snapshot to the compilers
//! and verify refactors in a private directory. No live source is rewritten.
use super::{run::Mode, *};
use std::io::{Read, Write};

const LIMIT: usize = 32 * 1024 * 1024;
pub(super) fn create(path: &Path, data: &[u8]) -> ResultOf<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(err)?;
    }
    fs::File::create_new(path)
        .and_then(|mut f| f.write_all(data))
        .map_err(err)
}
pub(super) fn metadata(path: &Path, limit: u64) -> ResultOf<Value> {
    let f = fs::symlink_metadata(path).map_err(err)?;
    if !f.is_file() || f.len() > limit {
        return Err("The tool returned an invalid or oversized result.".into());
    }
    let mut buf = Vec::with_capacity(f.len() as usize);
    fs::File::open(path)
        .map_err(err)?
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(err)?;
    if buf.len() as u64 > limit {
        return Err("The tool output changed. Retry the operation.".into());
    }
    serde_json::from_slice(&buf).map_err(err)
}
fn cp(paths: &[PathBuf]) -> ResultOf<String> {
    let s = env::join_paths(paths)
        .map_err(err)?
        .into_string()
        .map_err(|_| "Non-Unicode classpath.")?;
    if s.is_empty() || s.contains(['\0', '\r', '\n']) || s.len() > 128 * 1024 {
        return Err("Check the JVM classpath.".into());
    }
    Ok(s)
}
fn test_source(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower
        .split('/')
        .any(|part| matches!(part, "test" | "tests"))
        || ["test.kt", "test.java", "tests.kt", "tests.java"]
            .iter()
            .any(|suffix| lower.ends_with(suffix))
}
fn safe_name(p: &str) -> bool {
    p.rsplit_once('.').is_some_and(|(stem, _)| {
        !stem.is_empty()
            && stem
                .chars()
                .enumerate()
                .all(|(n, c)| c == '_' || c.is_ascii_alphabetic() || (n > 0 && c.is_ascii_digit()))
    })
}
fn mapped_name(a: &Value, paths: &[String]) -> ResultOf<Option<(String, String)>> {
    if a["rename"].is_null() {
        return Ok(None);
    }
    let from = field(&a["rename"], "from")?;
    let to = field(&a["rename"], "to")?;
    if !valid(to)
        || !code(to)
        || !a["edits"][from].is_string()
        || Path::new(from).parent() != Path::new(to).parent()
        || Path::new(from).extension() != Path::new(to).extension()
        || !safe_name(to.rsplit('/').next().unwrap_or(""))
        || paths.iter().any(|p| p.to_lowercase() == to.to_lowercase())
    {
        return Err("Use a new Java or Kotlin filename in the same folder.".into());
    }
    Ok(Some((from.to_owned(), to.to_owned())))
}
fn valid_task(value: &str) -> bool {
    value.len() <= 255
        && value
            .strip_prefix(':')
            .unwrap_or(value)
            .split(':')
            .all(|s| {
                !s.is_empty()
                    && s.chars()
                        .enumerate()
                        .all(|(i, c)| c.is_alphanumeric() || c == '_' || (i > 0 && c == '-'))
            })
}
fn checked_paths(v: &Value) -> ResultOf<Vec<PathBuf>> {
    let paths = strings(v, 16384)?;
    let mut result = Vec::new();
    for s in paths {
        if !Path::new(&s).is_absolute()
            || s.contains(['\r', '\n', '*'])
            || s.contains(if cfg!(windows) { ';' } else { ':' })
        {
            return Err("Invalid dependency path.".into());
        }
        result.push(PathBuf::from(s))
    }
    Ok(result)
}
struct Inputs {
    work: PathBuf,
    base: PathBuf,
    classes: PathBuf,
    files: BTreeMap<String, String>,
    versions: BTreeMap<String, String>,
    external: Vec<PathBuf>,
    maven: Vec<Value>,
}
impl Inputs {
    fn sources(&self) -> Vec<String> {
        self.files.keys().filter(|p| code(p)).cloned().collect()
    }
}
impl Job {
    fn read(&mut self, path: &str) -> ResultOf<(String, String)> {
        if let Some(ws) = self.ws.as_mut() {
            let data = ws.request("read", &json!({"root":self.a["root"],"path":path}))?;
            return Ok((
                field(&data, "text")?.to_owned(),
                field(&data, "version")?.to_owned(),
            ));
        }
        let text = field(&self.a["files"], path)?;
        Ok((text.to_owned(), version(text)))
    }
    fn unchanged(&mut self, inputs: &Inputs) -> ResultOf<()> {
        if self.ws.is_none() {
            return Ok(());
        }
        for (p, v) in &inputs.versions {
            if self.control.cancelled() {
                return Err("Stopped.".into());
            }
            if self.read(p)?.1 != *v {
                return Err(format!(
                    "{p} changed during analysis. Refresh the project and sync again."
                ));
            }
        }
        Ok(())
    }
    fn prepare(&mut self, base: &Path) -> ResultOf<Inputs> {
        let verify = self.a["action"] == "verify";
        let work = match &self.ws {
            Some(ws) if !verify => ws.root().to_owned(),
            _ => base.join("source"),
        };
        let classes = base.join("classes");
        fs::create_dir(&classes).map_err(err)?;
        let mut inputs = Inputs {
            work,
            base: base.to_owned(),
            classes,
            files: BTreeMap::new(),
            versions: BTreeMap::new(),
            external: vec![],
            maven: vec![],
        };
        let old = if verify {
            let snap = self
                .snapshot
                .lock()
                .unwrap()
                .clone()
                .filter(|s| {
                    s.id == self.a["baseId"]
                        && s.root == self.a["root"]
                        && s.engine == self.a["engine"]
                        && s.versions.len() == self.paths.len()
                })
                .ok_or("Sync the project before checking this refactor.")?;
            self.a["edits"]
                .as_object()
                .filter(|edits| {
                    !edits.is_empty()
                        && edits
                            .iter()
                            .all(|(k, v)| code(k) && v.is_string() && snap.versions.contains_key(k))
                })
                .ok_or("Refactor edits must refer to indexed Java or Kotlin sources.")?;
            inputs.external = snap.external;
            inputs.maven = snap.maven;
            Some(snap.versions)
        } else {
            None
        };
        let rename = if verify {
            mapped_name(&self.a, &self.paths)?
        } else {
            None
        };
        let mut total = 0;
        for path in self.paths.clone() {
            if self.control.cancelled() {
                return Err("Stopped.".into());
            }
            let (mut text, version) = self.read(&path)?;
            if let Some(versions) = &old {
                if versions.get(&path) != Some(&version) {
                    return Err(format!(
                        "{path} changed. Refresh and sync before refactoring."
                    ));
                }
                if let Some(s) = self.a["edits"][&path].as_str() {
                    text = s.to_owned()
                }
            } else if self.ws.is_some()
                && self.a["action"] == "sync"
                && self.a["partialIndex"] != true
                && self.a["versions"][&path] != version
            {
                return Err(format!("{path} changed. Refresh and sync again."));
            }
            total += text.len();
            if total > LIMIT || text.len() > 4 * 1024 * 1024 {
                return Err("Direct JVM analysis supports up to 32 MB and 4 MB per file. Choose a smaller module.".into());
            }
            inputs.versions.insert(path.clone(), version);
            let p = rename
                .as_ref()
                .filter(|(from, _)| from == &path)
                .map_or(path, |(_, to)| to.clone());
            if self.ws.is_none() || verify {
                create(&inputs.work.join(&p), text.as_bytes())?
            }
            inputs.files.insert(p, text);
        }
        Ok(inputs)
    }
    pub(super) fn build(&mut self) -> ResultOf<i32> {
        let scratch = Scratch::create(&self.data)?;
        if self.control.attaching {
            let probe = scratch.0.join("ImpulseProbe.java");
            create(&probe, include_bytes!("../../ide/ImpulseProbe.java"))?;
            let mut cmd = self.tools.command("java")?;
            cmd.args(["--add-modules", "jdk.jdi"])
                .arg(probe)
                .arg("--attach")
                .arg(
                    self.a["attachPort"]
                        .as_u64()
                        .ok_or("Missing port.")?
                        .to_string(),
                );
            return self.run(&mut cmd, &scratch.0, Mode::Debug);
        }
        let mut inputs = self.prepare(&scratch.0)?;
        let action = field(&self.a, "action")?.to_owned();
        if action != "verify" {
            if self.a["engine"] == "gradle" {
                return self.gradle(&mut inputs, &action);
            }
            if self.a["engine"] == "maven" {
                return self.maven(&mut inputs, &action);
            }
        }
        let mut paths = inputs.sources();
        if !matches!(action.as_str(), "sync" | "test" | "verify") {
            paths.retain(|p| !test_source(p));
        }
        if paths.is_empty() {
            return Err("Open a folder with Java or Kotlin source files.".into());
        }
        if action == "verify" {
            self.control
                .log("Checking the refactor in a temporary copy…\n")
        }
        let mut classpath = vec![inputs.classes.clone()];
        classpath.extend(inputs.external.clone());
        if paths.iter().any(|p| p.ends_with(".kt")) {
            let home = self
                .tools
                .kotlin
                .as_ref()
                .ok_or("Set KOTLIN_HOME to a complete Kotlin compiler installation.")?;
            for lib in [
                "kotlin-stdlib.jar",
                "kotlin-stdlib-jdk7.jar",
                "kotlin-stdlib-jdk8.jar",
                "kotlin-reflect.jar",
            ] {
                let jar = home.join("lib").join(lib);
                if jar.is_file() {
                    classpath.push(jar)
                }
            }
        }
        if action == "verify" && !inputs.maven.is_empty() {
            let code = self.verify_maven(&inputs, &mut classpath)?;
            if code != 0 {
                return Ok(code);
            }
        } else {
            let status = self.compile(&inputs, &paths, &inputs.classes, &classpath, "", "")?;
            if status != 0 {
                return Ok(status);
            }
        }
        let cp = cp(&classpath)?;
        match action.as_str() {
            "check" | "build" => {
                self.control
                    .log(format!("Compiled {} source files.\n", paths.len()));
                Ok(0)
            }
            "test" => {
                let tests = strings(&self.a["tests"], 512)?;
                if tests.is_empty() || !tests.iter().all(|t| entry(t)) {
                    return Err("Choose a Java or Kotlin test main.".into());
                }
                let mut result = 0;
                for name in tests {
                    if self.control.cancelled() {
                        return Ok(130);
                    }
                    self.control.log(format!("Testing {name}…\n"));
                    let mut cmd = self.tools.command("java")?;
                    let code = self.run(
                        cmd.args(["-ea", "-cp", &cp, &name]),
                        &inputs.work,
                        Mode::Build,
                    )?;
                    if code != 0 {
                        result = code
                    }
                    self.control.event(json!({"event":"test","name":name,"passed":code==0,
                        "message":if code==0{String::new()}else{format!("Exited {code}. See JVM output.")}}));
                }
                Ok(result)
            }
            "run" | "debug" => self.launch(&inputs, &cp, field(&self.a, "entry")?),
            "sync" | "verify" => self.index(&inputs, &cp),
            _ => Err("Choose Gradle or Maven for this action.".into()),
        }
    }
    fn compile(
        &self,
        input: &Inputs,
        paths: &[String],
        dest: &Path,
        classpath: &[PathBuf],
        release: &str,
        key: &str,
    ) -> ResultOf<i32> {
        let cp = cp(classpath)?;
        let list = |name: &str, kotlin: bool| -> ResultOf<String> {
            // Prefix all validated relative paths. Even @Files.java is an
            // ordinary source, never an argument-file directive or switch.
            let mut data = String::new();
            for path in paths.iter().filter(|s| kotlin || s.ends_with(".java")) {
                data.push_str("\"./");
                data.push_str(path);
                data.push_str("\"\n");
            }
            let f = input.base.join(format!("{name}-{key}.args"));
            create(&f, data.as_bytes())?;
            Ok(format!("@{}", f.display()))
        };
        if paths.iter().any(|p| p.ends_with(".kt")) {
            let home = self
                .tools
                .kotlin
                .as_ref()
                .ok_or("Set KOTLIN_HOME to your Kotlin SDK.")?;
            self.control.log("Compiling Kotlin…\n");
            let mut cmd = self.tools.command("java")?;
            cmd.arg("-cp")
                .arg(home.join("lib/*"))
                .arg("org.jetbrains.kotlin.cli.jvm.K2JVMCompiler")
                .arg("-kotlin-home")
                .arg(home)
                .args(["-java-parameters", "-classpath", &cp, "-d"])
                .arg(dest)
                .arg(list("kt", true)?);
            let status = self.run(&mut cmd, &input.work, Mode::Build)?;
            if status != 0 {
                return Ok(status);
            }
        }
        if paths.iter().any(|p| p.ends_with(".java")) {
            self.control.log("Compiling Java…\n");
            let mut cmd = self.tools.command("javac")?;
            cmd.args(["-g", "-encoding", "UTF-8", "-proc:none", "-cp", &cp, "-d"])
                .arg(dest);
            if !release.is_empty() {
                cmd.args(["--release", release]);
            }
            return self.run(cmd.arg(list("java", false)?), &input.work, Mode::Build);
        }
        Ok(0)
    }
    fn launch(&self, input: &Inputs, cp: &str, main: &str) -> ResultOf<i32> {
        if !entry(main) {
            return Err("Choose a JVM main class.".into());
        }
        let args = if self.a["args"].is_null() {
            vec![]
        } else {
            strings(&self.a["args"], 512)?
        };
        if args.iter().map(String::len).sum::<usize>() > 65536 {
            return Err("Shorten the program arguments.".into());
        }
        let mut cmd = self.tools.command("java")?;
        add_profile(&mut cmd, &self.a)?;
        if let Some(seconds) = self.a["profileSeconds"].as_u64() {
            cmd.args(super::profile::flags(&input.base, seconds)?)
                .args(["-ea", "-cp", cp, main])
                .args(args);
            return self.record(&input.work, &input.base, &mut cmd, main, seconds);
        }
        let mode = if self.control.debug {
            let probe = input.base.join("ImpulseProbe.java");
            create(&probe, include_bytes!("../../ide/ImpulseProbe.java"))?;
            cmd.args(["--add-modules", "jdk.jdi"]).arg(probe);
            self.control.log(format!("Debugging {main}…\n"));
            Mode::Debug
        } else {
            cmd.args(["-ea", "-cp"]);
            self.control.log(format!("Running {main}…\n"));
            Mode::Interactive
        };
        self.run(cmd.arg(cp).arg(main).args(args), &input.work, mode)
    }
    fn index(&mut self, input: &Inputs, classpath: &str) -> ResultOf<i32> {
        let paths = input.sources();
        let mixed =
            paths.iter().any(|p| p.ends_with(".kt")) && paths.iter().any(|p| p.ends_with(".java"));
        for kotlin in [false, true] {
            let lang = if kotlin { "Kotlin" } else { "Java" };
            let list: Vec<_> = paths
                .iter()
                .filter(|p| p.ends_with(".kt") == kotlin)
                .collect();
            if list.is_empty() {
                continue;
            }
            self.control.log(format!("Resolving {lang} calls…\n"));
            let (name, src) = if kotlin {
                (
                    "ImpulseKotlin.java",
                    include_str!("../../ide/ImpulseKotlin.java"),
                )
            } else {
                (
                    "ImpulseSymbols.java",
                    include_str!("../../ide/ImpulseSymbols.java"),
                )
            };
            create(&input.base.join(name), src.as_bytes())?;
            let mut contents = B64.encode(classpath) + "\n";
            for p in paths.iter().filter(|p| kotlin || p.ends_with(".java")) {
                contents.push_str(&B64.encode(p));
                contents.push('\t');
                contents.push_str(&B64.encode(&input.files[p]));
                contents.push('\n');
                if contents.len() > 48 * 1024 * 1024 {
                    return Err("Choose a smaller source root.".into());
                }
            }
            let manifest = input.base.join(format!("{lang}.input"));
            let target = input.base.join(format!("{lang}.json"));
            create(&manifest, contents.as_bytes())?;
            let mut cmd = self.tools.command("java")?;
            cmd.args(["--add-modules", "jdk.compiler", "-Xmx768m"]);
            if kotlin {
                let sdk = self
                    .tools
                    .kotlin
                    .as_ref()
                    .ok_or("Set KOTLIN_HOME to analyze Kotlin sources.")?;
                cmd.arg("-cp").arg(sdk.join("lib/*"));
            }
            cmd.arg(input.base.join(name)).arg(manifest).arg(&target);
            if mixed {
                cmd.arg("mixed");
            }
            let selection = &self.a["selection"];
            if let Some(i) = list.iter().position(|p| selection["path"] == p.as_str()) {
                let left = selection["start"].as_u64().unwrap_or(0);
                let right = selection["end"].as_u64().unwrap_or(0);
                if right <= left || right > 32_000_000 || right - left > 16384 {
                    return Err("Select one expression of up to 16,384 characters.".into());
                }
                cmd.args([
                    "selection".to_owned(),
                    i.to_string(),
                    left.to_string(),
                    right.to_string(),
                ]);
            }
            let status = self.run(&mut cmd, &input.base, Mode::Build)?;
            if status != 0 {
                return Ok(status);
            }
            let mut packet = metadata(&target, 8 * 1024 * 1024)?;
            if !["methods", "bodies", "signatures"]
                .iter()
                .all(|k| packet[*k].is_array())
                || (mixed && packet["interop"]["version"] != 1)
            {
                return Err(format!(
                    "Incomplete {lang} symbol results. Sync both languages again."
                ));
            }
            packet["event"] = json!("symbols");
            packet["files"] = json!(list);
            packet["language"] = json!(lang);
            self.control.event(packet);
        }
        self.unchanged(input)?;
        if self.a["action"] == "sync" {
            *self.snapshot.lock().unwrap() = Some(Snapshot {
                id: self.control.id.clone(),
                root: field(&self.a, "root")?.to_owned(),
                engine: field(&self.a, "engine")?.to_owned(),
                versions: input.versions.clone(),
                external: input.external.clone(),
                maven: input.maven.clone(),
            });
        }
        Ok(0)
    }
}

fn wrapper(root: &Path, rel: &str) -> ResultOf<bool> {
    let mut path = root.to_owned();
    for part in rel.split('/') {
        path.push(part);
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(err(e)),
        };
        #[cfg(windows)]
        let linked = {
            use std::os::windows::fs::MetadataExt;
            meta.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let linked = meta.is_symlink();
        if linked {
            return Err(
                "Use a regular project wrapper or disable it in the run configuration.".into(),
            );
        }
    }
    Ok(path.is_file())
}
fn roots(list: &Value) -> ResultOf<Vec<String>> {
    let mut result = Vec::new();
    for root in strings(list, 16384)? {
        let path = root.replace('\\', "/");
        if !path.is_empty()
            && path.split('/').any(|s| {
                s.is_empty() || s == "." || s == ".." || s.contains([':', '\n', '\0', '\r'])
            })
        {
            return Err("Invalid project source folder.".into());
        }
        result.push(path)
    }
    Ok(result)
}
fn add_profile(cmd: &mut Command, a: &Value) -> ResultOf<()> {
    let profile = a["springProfile"].as_str().unwrap_or_default();
    if !profile.is_empty() {
        if !matches!(a["action"].as_str(), Some("run" | "debug"))
            || a["engine"] != "gradle"
            || a["task"].as_str().and_then(|s| s.rsplit(':').next()) != Some("bootRun")
            || profile.len() > 64
            || !profile
                .chars()
                .enumerate()
                .all(|(i, c)| c.is_ascii_alphanumeric() || (i > 0 && "._-".contains(c)))
        {
            return Err("Choose a valid Spring profile and a bootRun task.".into());
        }
        cmd.env("SPRING_PROFILES_ACTIVE", profile);
    }
    Ok(())
}
impl Job {
    fn model(&self, modules: &[Value], entries: &[PathBuf], main: &str) {
        let jars: Vec<_> = entries
            .iter()
            .filter(|p| p.extension().is_some_and(|e| e == "jar"))
            .filter_map(|p| p.file_name()?.to_str())
            .collect();
        self.control.log(format!(
            "Resolved {} modules, {} classpath entries and {} JARs.\n",
            modules.len(),
            entries.len(),
            jars.len()
        ));
        self.control.event(json!({"event":"model","modules":modules,"jars":jars,"entries":entries.len(),"main":main}))
    }
    fn sync_model(&mut self, input: &mut Inputs, entries: Vec<PathBuf>) -> ResultOf<i32> {
        if self.a["partialIndex"] == true {
            self.control.log("Module sync complete. Open a smaller source root to resolve Java and Kotlin calls.\n");
            return Ok(0);
        }
        input.external = entries;
        if !input.maven.is_empty() {
            maven_groups(input)?;
        }
        self.index(input, &cp(&input.external)?)
    }
    fn gradle(&mut self, input: &mut Inputs, action: &str) -> ResultOf<i32> {
        let task = field(&self.a, "task")?;
        let filter = self.a["filter"].as_str().unwrap_or_default();
        if !valid_task(task)
            || filter.len() > 512
            || filter.starts_with(['-', '@'])
            || filter.chars().any(char::is_control)
        {
            return Err("Use a task such as :app:test and a valid test filter.".into());
        }
        let mut cmd = self.tools.command("java")?;
        add_profile(&mut cmd, &self.a)?;
        let jar = "gradle/wrapper/gradle-wrapper.jar";
        if self.a["wrapper"] == true && wrapper(&input.work, jar)? {
            cmd.arg("-classpath")
                .arg(input.work.join(jar))
                .arg("org.gradle.wrapper.GradleWrapperMain");
        } else {
            let lib = self
                .tools
                .gradle
                .as_ref()
                .ok_or("Set GRADLE_HOME or include a project wrapper JAR.")?
                .join("lib");
            if let Some(agent) = jar_in(&lib.join("agents"), "gradle-instrumentation-agent-") {
                cmd.arg(format!("-javaagent:{}", agent.display()));
            }
            if let Some(cli) = jar_in(&lib, "gradle-gradle-cli-main-") {
                cmd.arg("-jar").arg(cli);
            } else {
                cmd.arg("-cp")
                    .arg(jar_in(&lib, "gradle-launcher-").ok_or("Select a Gradle distribution.")?)
                    .arg("org.gradle.launcher.GradleMain");
            }
        }
        cmd.args(["--console=plain", "--no-daemon"]);
        if self.a["offline"] == true {
            cmd.arg("--offline");
        }
        self.control.log(format!("Gradle · {task}\n"));
        let profiling = self.a["profileSeconds"].is_u64();
        if !matches!(action, "debug" | "sync") && !profiling {
            cmd.arg(task);
            if action == "tasks" {
                cmd.arg("--all");
            }
            if action == "test" && !filter.is_empty() {
                cmd.args(["--tests", filter]);
            }
            let mode = if matches!(action, "run" | "gradle") {
                Mode::Interactive
            } else {
                Mode::Build
            };
            return self.build_phase(input, &mut cmd, mode, action, false);
        }
        let script = input.base.join("ImpulseModel.gradle");
        let model = input.base.join("model.json");
        create(&script, include_bytes!("../../ide/ImpulseModel.gradle"))?;
        cmd.args(["--no-configuration-cache", "--init-script"])
            .arg(script)
            .arg(format!("-Dimpulse.model={}", model.display()));
        if action == "debug" || profiling {
            cmd.arg(format!("-Dimpulse.debugTask={task}"));
        }
        let status = self.run(
            cmd.arg(":impulseResolveWorkspace"),
            &input.work,
            Mode::Build,
        )?;
        if status != 0 {
            return Ok(status);
        }
        let raw = metadata(&model, 16 * 1024 * 1024)?;
        let entries = checked_paths(&raw["classpath"])?;
        let main = field(&raw, "entry")?;
        let mut visible = Vec::new();
        for module in modules(&raw)? {
            visible.push(json!({"name":field(module,"name")?,"links":strings(&module["links"],2048)?,"roots":roots(&module["roots"])?}));
        }
        self.model(&visible, &entries, main);
        if action == "sync" {
            return self.sync_model(input, entries);
        }
        self.launch(input, &cp(&entries)?, main)
    }
    fn build_phase(
        &self,
        input: &Inputs,
        cmd: &mut Command,
        mode: Mode,
        action: &str,
        maven: bool,
    ) -> ResultOf<i32> {
        let start = SystemTime::now();
        let status = self.run(cmd, &input.work, mode)?;
        if !self.control.cancelled() && matches!(action, "test" | "build" | "gradle" | "maven") {
            self.report_tests(input, start, maven)?;
        }
        Ok(status)
    }
}
fn modules(raw: &Value) -> ResultOf<&Vec<Value>> {
    raw["modules"]
        .as_array()
        .filter(|v| !v.is_empty() && v.len() <= 2048)
        .ok_or("No JVM modules. Check active profiles and source sets.".into())
}
fn maven_groups(input: &Inputs) -> ResultOf<Vec<Vec<String>>> {
    let mut owners = BTreeMap::<String, Vec<usize>>::new();
    let mut sets = Vec::new();
    for module in &input.maven {
        for kind in ["roots", "tests"] {
            let i = sets.len();
            sets.push(Vec::new());
            for folder in roots(&module[kind])? {
                owners.entry(folder).or_default().push(i)
            }
        }
    }
    for source in input.sources() {
        let mut matches = HashSet::new();
        for parent in Path::new(&source).ancestors().skip(1) {
            if let Some(ids) = owners.get(parent.to_str().unwrap_or("")) {
                matches.extend(ids.iter().copied())
            }
        }
        if matches.len() != 1 {
            return Err(format!(
                "Maven must own each source exactly once. Check source roots for {source}."
            ));
        }
        sets[*matches.iter().next().unwrap()].push(source);
    }
    Ok(sets)
}
impl Job {
    fn verify_maven(&self, input: &Inputs, classpath: &mut Vec<PathBuf>) -> ResultOf<i32> {
        let groups = maven_groups(input)?;
        let mut outputs = BTreeMap::new();
        for (i, m) in input.maven.iter().enumerate() {
            for (j, key) in ["output", "testOutput"].into_iter().enumerate() {
                let old = PathBuf::from(field(m, key)?);
                let dest = input.classes.join(format!("set-{}", i * 2 + j));
                fs::create_dir_all(&dest).map_err(err)?;
                outputs.insert(old, dest);
            }
        }
        let substitute = |entries: &mut [PathBuf]| {
            for path in entries {
                if let Some(replacement) = outputs.get(path) {
                    *path = replacement.clone()
                }
            }
        };
        substitute(classpath);
        for (n, paths) in groups.iter().enumerate() {
            if paths.is_empty() {
                continue;
            }
            let m = &input.maven[n / 2];
            let (output, kind) = if n % 2 == 0 {
                ("output", "compile")
            } else {
                ("testOutput", "test")
            };
            let dest = &outputs[Path::new(field(m, output)?)];
            let mut cp = checked_paths(&m[kind])?;
            substitute(&mut cp);
            if !cp.contains(dest) {
                cp.insert(0, dest.clone())
            }
            self.control
                .log(format!("Checking {} · {kind}…\n", field(m, "name")?));
            let code = self.compile(
                input,
                paths,
                dest,
                &cp,
                field(m, "release")?,
                &n.to_string(),
            )?;
            if code != 0 {
                return Ok(code);
            }
        }
        Ok(0)
    }
}

const GOALS: [(&str, &str); 6] = [
    ("validate", "Validate the project model"),
    ("compile", "Compile main sources"),
    ("test-compile", "Compile application and test sources"),
    ("test", "Run unit tests"),
    ("package", "Build distributable artifacts"),
    ("verify", "Check integration tests and packages"),
];
impl Job {
    fn maven_command(&self, input: &Inputs) -> ResultOf<Command> {
        let mut cmd = self.tools.command("java")?;
        let jar = ".mvn/wrapper/maven-wrapper.jar";
        cmd.arg(format!(
            "-Dmaven.multiModuleProjectDirectory={}",
            input.work.display()
        ));
        #[cfg(test)]
        if let Some(repo) = env::var_os("IMPULSE_MAVEN_TEST_REPOSITORY") {
            cmd.arg(format!("-Dmaven.repo.local={}", Path::new(&repo).display()));
        }
        if self.a["wrapper"] == true && wrapper(&input.work, jar)? {
            cmd.arg("-classpath")
                .arg(input.work.join(jar))
                .arg("org.apache.maven.wrapper.MavenWrapperMain");
        } else {
            let home = self
                .tools
                .maven
                .as_ref()
                .ok_or("Set MAVEN_HOME to Maven 3.9 or include the project wrapper JAR.")?;
            cmd.arg("-classpath")
                .arg(home.join("boot/*"))
                .arg(format!(
                    "-Dclassworlds.conf={}",
                    home.join("bin/m2.conf").display()
                ))
                .arg(format!("-Dmaven.home={}", home.display()))
                .arg("org.codehaus.plexus.classworlds.launcher.Launcher");
        }
        cmd.args([
            "--batch-mode",
            "--no-transfer-progress",
            "-Dstyle.color=never",
        ]);
        if self.a["offline"] == true {
            cmd.arg("--offline");
        }
        Ok(cmd)
    }
    fn prepare_maven(&self, input: &Inputs) -> ResultOf<i32> {
        let mut text = Vec::new();
        let status = self.execute(
            self.maven_command(input)?.arg("--version"),
            &input.work,
            Mode::Build,
            Some(&mut text),
        )?;
        if status != 0 {
            return Ok(status);
        }
        let version = String::from_utf8_lossy(&text);
        let home = version
            .lines()
            .find_map(|line| line.strip_prefix("Maven home: "))
            .map(|s| Path::new(s.trim()))
            .filter(|p| {
                p.is_absolute() && p.join("lib").is_dir() && version.contains("Apache Maven 3.")
            })
            .ok_or("Use Maven 3.9 or a compatible 3.x wrapper for import, run and debug.")?;
        let src = input.base.join("ImpulseMaven.java");
        let dest = input.base.join("extension");
        create(&src, include_bytes!("../../ide/ImpulseMaven.java"))?;
        create(&dest.join("META-INF/plexus/components.xml"),br#"<component-set><components><component>
          <role>org.apache.maven.eventspy.EventSpy</role><role-hint>impulse</role-hint>
          <implementation>io.impulse.ide.ImpulseMaven</implementation></component></components></component-set>"#)?;
        let mut javac = self.tools.command("javac")?;
        javac
            .args(["-proc:none", "-encoding", "UTF-8", "--release", "11", "-cp"])
            .arg(home.join("lib/*"))
            .arg("-d")
            .arg(&dest)
            .arg(src);
        self.run(&mut javac, &input.base, Mode::Build)
    }
    fn maven(&mut self, input: &mut Inputs, action: &str) -> ResultOf<i32> {
        if !input.files.contains_key("pom.xml") {
            return Err("Open the project folder containing the root pom.xml.".into());
        }
        let goal = match action {
            "sync" | "check" => "test-compile",
            "run" | "debug" => "compile",
            "build" => "package",
            "tasks" => "validate",
            "test" => "test",
            "maven" => field(&self.a, "task")?,
            _ => "",
        };
        if !GOALS.iter().any(|g| g.0 == goal) {
            return Err("Choose a listed Maven lifecycle phase.".into());
        }
        self.control.log(format!("Maven · {goal}\n"));
        let mut cmd = self.maven_command(input)?;
        let resolve = matches!(action, "sync" | "run" | "debug");
        let model = input.base.join("model.json");
        if resolve {
            let code = self.prepare_maven(input)?;
            if code != 0 {
                return Ok(code);
            }
            cmd.arg(format!(
                "-Dmaven.ext.class.path={}",
                input.base.join("extension").display()
            ))
            .arg(format!("-Dimpulse.model={}", model.display()));
        }
        let filter = self.a["filter"].as_str().unwrap_or_default();
        if action == "test" && !filter.is_empty() {
            if filter.len() > 512
                || !filter.chars().enumerate().all(|(n, c)| {
                    c.is_alphanumeric() || "_$*".contains(c) || (n > 0 && ".?#,+-".contains(c))
                })
            {
                return Err("Use a Surefire pattern such as AppTest or AppTest#greet.".into());
            }
            cmd.arg(format!("-Dtest={filter}"))
                .arg("-Dsurefire.failIfNoSpecifiedTests=false");
        }
        let status = self.build_phase(input, cmd.arg(goal), Mode::Build, action, true)?;
        if status != 0 {
            return Ok(status);
        }
        if action == "tasks" {
            let tasks: Vec<_> = GOALS
                .iter()
                .map(|(name, detail)| json!({"name":name,"detail":detail,"section":"Lifecycle"}))
                .collect();
            self.control.event(json!({"event":"goals","tasks":tasks}));
        }
        if !resolve {
            return Ok(0);
        }
        let raw = metadata(&model, 16 * 1024 * 1024)?;
        let entries = checked_paths(&raw["classpath"])?;
        let modules = modules(&raw)?;
        let mut visible = Vec::new();
        let mut outputs = HashSet::new();
        let mut matches = Vec::new();
        let mut configured = Vec::new();
        let selected = self.a["entry"].as_str().unwrap_or_default();
        let path = self.a["entryPath"].as_str().unwrap_or_default();
        for m in modules {
            for key in ["output", "testOutput"] {
                if !outputs.insert(checked_paths(&json!([field(m, key)?]))?[0].clone()) {
                    return Err("Choose distinct Maven module and test output folders.".into());
                }
            }
            for key in ["compile", "test", "runtime"] {
                checked_paths(&m[key])?;
            }
            let release = field(m, "release")?;
            if release.len() > 2 || !release.bytes().all(|b| b.is_ascii_digit()) {
                return Err("Check the Maven compiler release.".into());
            }
            let folders = roots(&m["roots"])?;
            visible.push(
                json!({"name":field(m,"name")?,"links":strings(&m["links"],2048)?,
                "roots":folders,"tests":roots(&m["tests"])?}),
            );
            if !path.is_empty()
                && folders.iter().any(|s| {
                    s.is_empty() || path.strip_prefix(s).is_some_and(|p| p.starts_with('/'))
                })
            {
                matches.push(m);
            }
            let declared = field(m, "entry")?;
            if entry(declared) && (selected.is_empty() || declared == selected) {
                configured.push(m)
            }
        }
        if matches.is_empty() {
            matches = configured
        }
        if matches.is_empty() && modules.len() == 1 {
            matches.push(&modules[0])
        }
        let main = if selected.is_empty() && matches.len() == 1 {
            field(matches[0], "entry")?
        } else {
            selected
        };
        self.model(&visible, &entries, main);
        if action == "sync" {
            input.maven = modules.clone();
            return self.sync_model(input, entries);
        }
        if !entry(main) || matches.len() != 1 {
            return Err(
                "Select a main class in a Maven module or configure one mainClass in the POM."
                    .into(),
            );
        }
        self.launch(input, &cp(&checked_paths(&matches[0]["runtime"])?)?, main)
    }
    fn report_tests(&self, input: &Inputs, start: SystemTime, maven: bool) -> ResultOf<()> {
        let mut stack = vec![input.work.clone()];
        let (mut visited, mut count, mut budget) = (0, 0, 32 * 1024 * 1024u64);
        while let Some(dir) = stack.pop() {
            let parent = dir.file_name().and_then(|s| s.to_str()).unwrap_or_default();
            let Ok(list) = fs::read_dir(&dir) else {
                continue;
            };
            for item in list.flatten() {
                visited += 1;
                if visited > 50000 || budget == 0 || count >= 5000 || self.control.cancelled() {
                    return Ok(());
                }
                let p = item.path();
                let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                    continue;
                };
                if name.starts_with('.') {
                    continue;
                }
                let Ok(info) = item.metadata() else { continue };
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if info.file_attributes() & 0x400 != 0 {
                        continue;
                    }
                }
                if info.is_symlink() {
                    continue;
                }
                if info.is_dir() {
                    if !matches!(name, "node_modules" | "src" | "vendor" | "out")
                        && name != if maven { "build" } else { "target" }
                        && (parent != "build" || name == "test-results")
                        && (parent != "target"
                            || matches!(name, "surefire-reports" | "failsafe-reports"))
                    {
                        stack.push(p);
                    }
                    continue;
                }
                if !info.is_file()
                    || !name.starts_with("TEST-")
                    || !name.ends_with(".xml")
                    || !info.modified().is_ok_and(|t| t >= start)
                    || info.len() > budget.min(8 * 1024 * 1024)
                {
                    continue;
                }
                let relative = p
                    .strip_prefix(&input.work)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                let rel = format!("/{relative}");
                if !(if maven {
                    rel.contains("/target/surefire-reports/")
                        || rel.contains("/target/failsafe-reports/")
                } else {
                    rel.contains("/build/test-results/")
                }) {
                    continue;
                }
                budget -= info.len();
                let mut raw = String::new();
                let Ok(file) = fs::File::open(&p) else {
                    continue;
                };
                if file.take(info.len() + 1).read_to_string(&mut raw).is_err()
                    || raw.len() as u64 != info.len()
                {
                    continue;
                }
                read_report(&raw, 5000 - count, |e| {
                    count += 1;
                    self.control.event(e)
                });
            }
        }
        Ok(())
    }
}
fn read_report(raw: &str, remaining: usize, mut emit: impl FnMut(Value)) {
    if raw.contains('\0') || raw.contains("<!DOCTYPE") || raw.contains("<!ENTITY") {
        return;
    }
    let options = roxmltree::ParsingOptions {
        nodes_limit: 100_000,
        allow_dtd: false,
        ..Default::default()
    };
    let Ok(doc) = roxmltree::Document::parse_with_options(raw, options) else {
        return;
    };
    for test in doc
        .descendants()
        .filter(|n| n.has_tag_name("testcase"))
        .take(remaining)
    {
        let name = [test.attribute("classname"), test.attribute("name")]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(".");
        let skipped = test.children().any(|n| n.has_tag_name("skipped"));
        let failure = test
            .children()
            .find(|n| n.has_tag_name("failure") || n.has_tag_name("error"));
        let mut message = String::new();
        if let Some(f) = failure {
            let header: String = f
                .attribute("message")
                .unwrap_or("Test failed")
                .chars()
                .take(2048)
                .collect();
            let detail: String = f
                .text()
                .unwrap_or_default()
                .trim()
                .chars()
                .take(8192)
                .collect();
            message = if detail.is_empty() {
                header
            } else if detail.starts_with(&header) {
                detail
            } else {
                format!("{header}\n{detail}")
            };
        }
        emit(
            json!({"event":"test","name":name.chars().take(512).collect::<String>(),"passed":failure.is_none(),"skipped":skipped,"message":message}),
        )
    }
}

#[cfg(test)]
mod checks {
    use super::*;
    #[test]
    fn test_source_filter() {
        for path in [
            "src/test/A.kt",
            "OneTests.java",
            "src/Tests/Mixed.java",
            "sample/MyTest.kt",
        ] {
            assert!(test_source(path));
        }
        for path in [
            "LatestImpl.java",
            "src/TestFixtures/Helper.kt",
            "contest/Example.java",
        ] {
            assert!(!test_source(path));
        }
    }
    #[test]
    fn junit_report_boundaries() {
        let mut rows = vec![];
        for raw in [
            "<testcase name='open'>",
            "<!DOCTYPE test><testcase/>",
            "<!ENTITY x 'x'><testcase/>",
            "<testcase/>\0",
        ] {
            read_report(raw, 10, |v| rows.push(v));
        }
        assert!(rows.is_empty());
        read_report(
            r#"<testsuite><testcase classname="org.acme.Test" name="ok"><system-out>ignored</system-out></testcase><testcase name="check &amp; compare"><failure message="mismatch"><![CDATA[1 < 2]]></failure></testcase><testcase name="not run"><skipped/></testcase><testcase name="ignore"/></testsuite>"#,
            3,
            |v| rows.push(v),
        );
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["message"], "");
        assert_eq!(rows[0]["name"], "org.acme.Test.ok");
        assert_eq!(rows[1]["name"], "check & compare");
        assert_eq!(rows[1]["passed"], false);
        assert_eq!(rows[1]["message"], "mismatch\n1 < 2");
        assert_eq!(rows[2]["skipped"], true);
    }
    #[test]
    fn launch_profiles() {
        let mut cmd = Command::new("java");
        let mut a = json!({"springProfile":"dev-local","action":"run","engine":"gradle","task":":app:bootRun"});
        assert!(add_profile(&mut cmd, &a).is_ok());
        for bad in [
            "-profile",
            "default,other",
            "../../path",
            "one\nother",
            " bad",
            "α",
        ] {
            a["springProfile"] = json!(bad);
            assert!(add_profile(&mut cmd, &a).is_err());
        }
        a["springProfile"] = json!("dev");
        a["task"] = json!("run");
        assert!(add_profile(&mut cmd, &a).is_err());
    }
}

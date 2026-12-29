// SPDX-License-Identifier: Apache-2.0
use super::*;
#[test]
fn validate_launch() {
    assert!(entry("dev.example.Main"));
    assert!(!entry("-javaagent:example"));
    assert!(build_path("app/pom.xml"));
    assert!(!build_path("../App.java"));
    assert!(!build_path("build/run.cmd"));
}

use std::time::Duration;
#[test]
fn parallel_projects_get_distinct_scratch_directories() {
    let base = Scratch::create(&env::temp_dir()).unwrap();
    let folders = thread::scope(|s| {
        (0..16)
            .map(|_| s.spawn(|| Scratch::create(&base.0).unwrap()))
            .collect::<Vec<_>>()
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(
        folders.iter().map(|d| &d.0).collect::<HashSet<_>>().len(),
        16
    );
    drop(folders);
    assert_eq!(fs::read_dir(&base.0).unwrap().count(), 0);
}
struct Host {
    app: Jvm,
    events: mpsc::Receiver<Value>,
    _home: Scratch,
}
fn host() -> Host {
    let home = Scratch::create(&env::temp_dir()).unwrap();
    let (tx, events) = mpsc::channel();
    Host {
        app: Jvm::new(home.0.join("Impulse Data"), move |e| tx.send(e).is_ok()),
        events,
        _home: home,
    }
}
fn project(engine: &str, action: &str, files: Value) -> Value {
    let paths = files.as_object().unwrap().keys().collect::<Vec<_>>();
    json!({"id":action,"engine":engine,"action":action,"root":"","paths":paths,"files":files,"entry":"Main","points":[],"args":[],"offline":true})
}
fn result(events: &[Value]) -> String {
    let mut text = String::new();
    for event in events {
        for key in ["text", "message"] {
            if let Some(t) = event[key].as_str() {
                text.push_str(t)
            }
        }
    }
    text
}
impl Host {
    fn start(&mut self, a: Value) {
        self.app.handle("jvmStart", a, None, |_| true).unwrap();
    }
    fn next(&self) -> Value {
        self.events
            .recv_timeout(Duration::from_secs(150))
            .expect("timed out waiting for JVM host")
    }
    fn finish(&self, code: i32) -> Vec<Value> {
        let mut events = Vec::new();
        loop {
            let e = self.next();
            let done = e["event"] == "end";
            events.push(e);
            if done {
                assert_eq!(events.last().unwrap()["code"], code, "{}", result(&events));
                return events;
            }
        }
    }
    fn send(&mut self, a: Value) {
        self.app.handle("jvmCommand", a, None, |_| false).unwrap();
    }
    fn wait(&self, want: &str) -> Value {
        let mut history = Vec::new();
        loop {
            let event = self.next();
            if event["event"] == want {
                return event;
            }
            let done = event["event"] == "end";
            history.push(event);
            assert!(!done, "waiting for {want}: {}", result(&history))
        }
    }
}
#[test]
fn reject_path_switch_and_untrusted_code() {
    let mut host = host();
    let files = json!({"Main.java":"class Main {}"});
    let mut a = project("javac", "check", files.clone());
    assert!(host
        .app
        .handle("jvmStart", a.clone(), None, |_| false)
        .unwrap_err()
        .contains("declined"));
    a["paths"] = json!(["../Main.java"]);
    assert!(host
        .app
        .handle("jvmStart", a, None, |_| panic!(
            "invalid files were trusted"
        ))
        .is_err());
    let bad = project(
        "gradle",
        "check",
        json!({"settings.gradle":"","Main.java":"class Main{}"}),
    );
    host.start(bad);
    assert!(result(&host.finish(1)).contains("task"));
    let mut pom = project("maven", "maven", json!({"pom.xml":"<project/>"}));
    pom["task"] = json!("deploy");
    host.start(pom);
    assert!(result(&host.finish(1)).contains("phase"));
}
#[test]
fn trust_is_scoped_and_reset() {
    let mut host = host();
    let data = host._home.0.join("recovery");
    let folder = host._home.0.join("workspace");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("Main.java"), "class Main{}").unwrap();
    let ws = Workspace::open(&folder, false, &data).unwrap();
    let a = json!({"root":ws.root(),"action":"verify","engine":"javac","paths":["Main.java"],"id":"safe"});
    host.app
        .handle("jvmStart", a.clone(), Some(&ws), |_| true)
        .unwrap();
    assert!(result(&host.finish(1)).contains("Sync"));
    host.app
        .handle("jvmStart", a.clone(), Some(&ws), |_| panic!())
        .unwrap();
    host.finish(1);
    host.app.reset();
    assert!(host
        .app
        .handle("jvmStart", a.clone(), Some(&ws), |_| false)
        .unwrap_err()
        .contains("declined"));
    let mut spoof = a;
    spoof["root"] = json!(data);
    assert!(host
        .app
        .handle("jvmStart", spoof, Some(&ws), |_| panic!())
        .is_err());
}
const MAIN: &str = r#"public class Main {
    public static void main(String[] args) throws Exception {
        int value = 21;
        int score = value * 2;
        System.out.println("Score: " + score);
        System.out.println(new java.util.Scanner(System.in).nextLine());
    }
}"#;
#[test]
#[ignore = "requires a JDK 21"]
fn java_input_debug_breakpoint_and_cancel() {
    let mut host = host();
    let mut a = project("javac", "run", json!({"a folder/Main.java":MAIN}));
    host.start(a.clone());
    host.wait("ready");
    host.send(json!({"id":"run","command":"input","text":"Impulse → success\n"}));
    let log = result(&host.finish(0));
    assert!(
        log.contains("Score: 42") && log.contains("Impulse → success"),
        "{log}"
    );
    a["action"] = json!("debug");
    a["id"] = json!("debug");
    a["points"] = json!([{"line":4,"path":"a folder/Main.java","condition":"value == 21"}]);
    host.start(a.clone());
    let pause = host.wait("paused");
    assert_eq!(pause["frames"][0]["line"], 4, "{pause}");
    assert!(pause.to_string().contains("21"));
    host.send(json!({"id":"debug","command":"evaluate","pause":pause["pause"],"request":4,"frame":0,"expressions":["value * 2","value = 7"]}));
    let evaluated = host.wait("evaluated");
    assert_eq!(evaluated["results"][0]["value"], "42", "{evaluated}");
    assert!(evaluated["results"][1]["error"].is_string());
    host.send(json!({"id":"debug","command":"runToCursor","line":5,"path":"a folder/Main.java"}));
    let second = host.wait("paused");
    assert_eq!(second["frames"][0]["line"], 5);
    assert!(second.to_string().contains("42"));
    host.send(json!({"id":"debug","command":"resume"}));
    host.send(json!({"id":"debug","command":"input","text":"finished\n"}));
    assert!(result(&host.finish(0)).contains("finished"));
    a["action"] = json!("run");
    host.start(a);
    host.wait("ready");
    host.send(json!({"id":"debug","command":"stop"}));
    host.finish(130);
}
#[test]
#[ignore = "requires JDK 21 and Kotlin 2.2.21"]
fn mixed_language_sync_and_recheck() {
    let mut host = host();
    let java="public class Main { public static void main(String[] args) {System.out.println(ScaleKt.scale(6));} }";
    let kotlin = "fun scale(x: Int): Int = x * 7";
    let files = json!({"Main.java":java,"Scale.kt":kotlin});
    let mut a = project("kotlinc", "sync", files.clone());
    host.start(a.clone());
    let e = host.finish(0);
    for lang in ["Java", "Kotlin"] {
        assert!(e.iter().any(|item| item["event"] == "symbols"
            && item["language"] == lang
            && item["interop"]["version"] == 1))
    }
    a["id"] = json!("candidate");
    a["baseId"] = json!("sync");
    a["action"] = json!("verify");
    a["edits"] = json!({"Main.java":java.replace("scale","stretch"),"Scale.kt":kotlin.replace("scale","stretch")});
    host.start(a.clone());
    let checked = host.finish(0);
    assert!(checked.iter().any(|e| e["language"] == "Kotlin"
        && e["methods"].as_array().is_some_and(|m| !m.is_empty())
        && e["interop"]["version"] == 1));
    assert!(checked
        .iter()
        .any(|e| e["language"] == "Java" && e["interop"]["version"] == 1));
    a["files"]["Main.java"] = json!(format!("{java} // external change"));
    host.start(a);
    assert!(result(&host.finish(1)).contains("changed"));
    let mut tests = project("kotlinc", "test", files);
    tests["tests"] = json!(["Main"]);
    host.start(tests);
    let events = host.finish(0);
    assert!(events
        .iter()
        .any(|e| e["event"] == "test" && e["passed"] == true));
    assert!(result(&events).contains("42"));
}
fn example(name: &str) -> Value {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/IDE/JVM")
        .join(name);
    let mut files = json!({});
    let mut queue = vec![root.clone()];
    while let Some(folder) = queue.pop() {
        for file in fs::read_dir(folder).unwrap().flatten() {
            let path = file.path();
            let p = path
                .strip_prefix(&root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if path.is_dir() {
                if !matches!(
                    file.file_name().to_str(),
                    Some("target" | "build" | ".gradle")
                ) {
                    queue.push(path)
                }
            } else if build_path(&p) {
                files[p] = json!(fs::read_to_string(path).unwrap())
            }
        }
    }
    files
}
#[test]
#[ignore = "requires JDK 21 and Gradle 8.14"]
fn gradle_dependency_model_run_and_test() {
    let mut host = host();
    let mut a = project("gradle", "sync", example("Gradle"));
    a["task"] = json!("classes");
    host.start(a.clone());
    let events = host.finish(0);
    assert!(events.iter().any(|e| e["event"] == "model"
        && e["modules"][0]["roots"]
            .to_string()
            .contains("src/main/java")));
    assert!(events.iter().any(|e| e["event"] == "symbols"));
    a["task"] = json!("run");
    a["action"] = json!("run");
    host.start(a.clone());
    assert!(result(&host.finish(0)).contains("Outgoing speed: 11.40"));
    a["task"] = json!("test");
    a["action"] = json!("test");
    host.start(a);
    assert!(result(&host.finish(0)).contains("BUILD SUCCESSFUL"));
}
#[test]
#[ignore = "requires JDK 21, Maven 3.9 and cached starter dependencies"]
fn maven_reactor_run_debug_tests_and_rename() {
    let mut host = host();
    let files = example("Maven");
    let mut a = project("maven", "sync", files.clone());
    a["entry"] = json!("dev.example.App");
    a["entryPath"] = json!("app/src/main/java/dev/example/App.java");
    host.start(a.clone());
    let events = host.finish(0);
    assert!(events
        .iter()
        .any(|e| e["event"] == "model" && e["modules"].as_array().unwrap().len() == 2));
    assert!(events.iter().any(|e| e["event"] == "symbols"));
    let mut edit = a.clone();
    edit["action"] = json!("verify");
    edit["id"] = json!("rename");
    edit["baseId"] = json!("sync");
    let mut edits = json!({});
    for (p, v) in files.as_object().unwrap() {
        if code(p) {
            edits[p] = json!(v.as_str().unwrap().replace("greet", "welcome"));
        }
    }
    edit["edits"] = edits;
    host.start(edit);
    let verified = host.finish(0);
    // Symbol identities are file/offset pairs, never copies of source.
    let packet = verified.iter().find(|e| e["event"] == "symbols").unwrap();
    assert!(
        packet["methods"].as_array().unwrap().iter().any(|sites| {
            let rows = sites.as_array().unwrap();
            rows.len() == 4
                && rows[1..].iter().all(|site| {
                    let p = packet["files"][site[0].as_u64().unwrap() as usize]
                        .as_str()
                        .unwrap();
                    let offset = site[1].as_u64().unwrap() as usize;
                    files[p].as_str().unwrap().replace("greet", "welcome")[offset..]
                        .starts_with("welcome")
                })
        }),
        "{packet}"
    );
    a["args"] = json!(["Impulse"]);
    a["action"] = json!("run");
    host.start(a.clone());
    assert!(result(&host.finish(0)).contains("Welcome, IMPULSE"));
    a["action"] = json!("debug");
    a["points"] = json!([{"line":6,"path":"core/src/main/java/dev/example/Core.java"}]);
    host.start(a.clone());
    let pause = host.wait("paused");
    assert!(pause.to_string().contains("IMPULSE"));
    host.send(json!({"id":"sync","command":"resume"}));
    host.finish(0);
    a["action"] = json!("test");
    a["filter"] = json!("AppTest#greets");
    host.start(a.clone());
    assert!(host.finish(0).iter().any(|e| e["event"] == "test"
        && e["passed"] == true
        && e["name"] == "dev.example.AppTest.greets"));
    let test = "app/src/test/java/dev/example/AppTest.java";
    a["files"][test] = json!(files[test]
        .as_str()
        .unwrap()
        .replace("Welcome, IMPULSE", "wrong"));
    host.start(a);
    let events = host.finish(1);
    assert!(events.iter().any(|e| e["event"] == "test"
        && e["passed"] == false
        && e["message"].as_str().unwrap().contains("AppTest.java")));
}

impl Host {
    fn inspect(&mut self, ws: Option<&Workspace>, a: Value) -> Reply {
        let (tx, rx) = mpsc::channel();
        self.app
            .inspect(a, ws, move |reply| tx.send(reply).unwrap());
        rx.recv_timeout(Duration::from_secs(90)).unwrap()
    }
}
#[test]
fn no_analysis_before_successful_build() {
    let mut host = host();
    let invalid = json!({"action":"analyze","baseId":"a","root":"","path":"Main.java","changes":{},"sequence":0,"cursor":0});
    assert!(host.inspect(None, invalid).unwrap_err().contains("Sync"));
}
#[test]
#[ignore = "requires JDK 21"]
fn live_compiler_unsaved_preview_and_external_changes() {
    let mut host = host();
    let root = host._home.0.join("Project Space");
    fs::create_dir(&root).unwrap();
    let main = "public class Main { int answer(){ return Other.n(); }}";
    let other = "class Other { static int n(){ return 42; }}";
    for (path, source) in [("Main.java", main), ("Other.java", other)] {
        fs::write(root.join(path), source).unwrap()
    }
    let mut ws = Workspace::open(&root, false, &host._home.0.join("Recovery")).unwrap();
    let mut sync = json!({"id":"saved","root":ws.root(),"action":"sync","engine":"javac","paths":["Main.java","Other.java"],"versions":{}});
    for key in ["Main.java", "Other.java"] {
        sync["versions"][key] = ws
            .request("read", &json!({"root":ws.root(),"path":key}))
            .unwrap()["version"]
            .clone()
    }
    host.app
        .handle("jvmStart", sync.clone(), Some(&ws), |_| true)
        .unwrap();
    host.finish(0);
    let broken = main.replace("Other.n", "Other.missing");
    let mut ask = json!({"action":"analyze","root":ws.root(),"baseId":"saved","cursor":0,"path":"Main.java","changes":{"Main.java":broken,"Other.java":other},"sequence":0});
    assert!(host.inspect(None, ask.clone()).is_err());
    let mut wrong = ask.clone();
    wrong["changes"]["../New.java"] = json!("");
    assert!(host.inspect(Some(&ws), wrong).is_err());
    let problems = host.inspect(Some(&ws), ask.clone()).unwrap();
    assert_eq!(problems["sequence"], 1);
    assert_eq!(
        problems["diagnostics"][0]["path"], "Main.java",
        "{problems}"
    );
    ask["action"] = json!("preview");
    ask["changes"] = json!({});
    ask["sequence"] = json!(1);
    ask["candidate"] = json!(main);
    let candidate = host.inspect(Some(&ws), ask.clone()).unwrap();
    assert_eq!(candidate["accepted"], true, "{candidate}");
    assert_eq!(host.inspect(Some(&ws), ask.clone()).unwrap()["seed"], true);
    ask["action"] = json!("analyze");
    ask["sequence"] = json!(2);
    let before_edit = host.inspect(Some(&ws), ask.clone()).unwrap();
    assert_eq!(before_edit["diagnostics"][0]["path"], "Main.java");
    ask["changes"] = json!({"Main.java":main});
    ask["sequence"] = json!(3);
    assert_eq!(
        host.inspect(Some(&ws), ask.clone()).unwrap()["diagnostics"],
        json!([])
    );
    ask["changes"] = json!({"Other.java":other.replace("n()","m()")});
    ask["sequence"] = json!(4);
    let dependent = host.inspect(Some(&ws), ask).unwrap();
    assert_eq!(
        dependent["diagnostics"][0]["path"], "Main.java",
        "{dependent}"
    );
    assert_eq!(fs::read_to_string(root.join("Main.java")).unwrap(), main);
    assert_eq!(fs::read_to_string(root.join("Other.java")).unwrap(), other);
    host.inspect(Some(&ws), json!({"action":"close"})).unwrap();
    fs::write(root.join("Other.java"), other.replace("42", "43")).unwrap();
    sync["baseId"] = json!("saved");
    sync["id"] = json!("refactor");
    sync["action"] = json!("verify");
    sync["edits"] = json!({"Main.java":main.replace("answer","answerNow")});
    host.app
        .handle("jvmStart", sync, Some(&ws), |_| panic!())
        .unwrap();
    assert!(result(&host.finish(1)).contains("Other.java changed"));
}

#[test]
#[ignore = "requires JDK 21 with Flight Recorder"]
fn flight_recording_real_samples_and_time_limit() {
    let mut host = host();
    let main = r#"public class Main {
        static volatile long marker=3;
        static volatile Object sink;
        static long loop(long n){return n * 7 + (n >>> 8);}
        public static void main(String[] args){
            System.out.println("working");
            while(true){
                for(int i=0;i<50000;i++)marker=loop(marker);
                sink=new byte[65536];
            }
        }
    }"#;
    let mut a = project("javac", "run", json!({"Main.java":main}));
    for bad in [json!(0), json!(2), json!("3"), json!(1000)] {
        a["profileSeconds"] = bad;
        assert!(host
            .app
            .handle("jvmStart", a.clone(), None, |_| panic!())
            .is_err());
    }
    a["profileSeconds"] = json!(3);
    a["args"] = json!(["not-for-the-report"]);
    host.start(a);
    let events = host.finish(0);
    let report = &events.iter().find(|e| e["event"] == "profile").unwrap()["report"];
    assert_eq!(report["entry"], "Main");
    assert_eq!(report["limited"], true);
    assert!(
        report["samples"].as_u64().unwrap() > 2,
        "{}",
        result(&events)
    );
    assert!(report["allocationEvents"].as_u64().unwrap() > 0);
    assert!(!report.to_string().contains("not-for-the-report"));
    assert!(report.to_string().contains("Main"));
}

#[test]
fn bounded_debugger_protocol() {
    let point = json!({"path":"Test.java","line":42,"condition":"i > 0","logMessage":"{i}\tµ","hitCount":3});
    assert_eq!(
        points(&json!({"points":[point]})).unwrap(),
        format!(
            "breakpoints2\t{}\t42\t{}\t{}\t3\n",
            B64.encode("Test.java"),
            B64.encode("i > 0"),
            B64.encode("{i}\tµ")
        )
    );
    for invalid in [json!(1.1), json!(-1), json!(1000000001)] {
        let mut bad = point.clone();
        bad["hitCount"] = invalid;
        assert!(points(&json!({"points":[bad]})).is_err());
    }
    let evaluate = json!({"request":4,"pause":7,"frame":0,"expressions":["i + 1","µ\n"]});
    assert_eq!(
        evaluate_message(&evaluate).unwrap(),
        format!(
            "evaluate\t4\t7\t0\t{}\t{}\n",
            B64.encode("i + 1"),
            B64.encode("µ\n")
        )
    );
    for (field, value) in [
        ("request", json!(0)),
        ("pause", json!(-1)),
        ("frame", json!(48)),
        ("expressions", json!([])),
        ("expressions", json!([" "])),
        ("expressions", json!(["a".repeat(2049)])),
        ("expressions", json!(vec!["x"; 33])),
    ] {
        let mut bad = evaluate.clone();
        bad[field] = value;
        assert!(evaluate_message(&bad).is_err());
    }
}

#[test]
fn verify_attach_and_pause_arguments() {
    assert!(thread_message(&json!({"pause":0,"thread":0})).is_err());
    assert!(thread_message(&json!({"pause":34,"thread":128})).is_err());
    assert_eq!(
        thread_message(&json!({"pause":34,"thread":3})).unwrap(),
        "thread\t34\t3\n"
    );
    assert!(exception_mode(&json!({"mode":"all\nstop"}), "mode").is_err());
    let mut host = host();
    let mut a = project("javac", "debug", json!({"Main.java":MAIN}));
    a["attachPort"] = json!(5005);
    assert!(host.app.handle("jvmStart", a, None, |_| panic!()).is_err());
    let folder = host._home.0.join("workspace");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("Main.java"), MAIN).unwrap();
    let ws = Workspace::open(&folder, false, &host.app.data).unwrap();
    for port in [
        json!(0),
        json!(65536),
        json!("host:5005"),
        json!(-1),
        json!(true),
    ] {
        let a = json!({"root":ws.root(),"action":"debug","engine":"javac","paths":["Main.java"],"id":"safe","attachPort":port});
        assert!(host
            .app
            .handle("jvmStart", a, Some(&ws), |_| panic!())
            .unwrap_err()
            .contains("port"));
    }
}

#[test]
#[ignore = "requires a JDK 21"]
fn attach_to_local_jvm_and_detach_without_terminating() {
    use std::{
        io::{BufRead, BufReader, Read, Write},
        process::{Child, Stdio},
        time::Instant,
    };
    struct Target(Child);
    impl Drop for Target {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut host = host();
    let folder = host._home.0.join("independent program");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("Main.java"), MAIN).unwrap();
    let ws = Workspace::open(&folder, false, &host.app.data).unwrap();
    assert!(host
        .app
        .tools
        .command("javac")
        .unwrap()
        .args(["-g", "Main.java"])
        .current_dir(&folder)
        .status()
        .unwrap()
        .success());
    let mut target = Target(
        host.app
            .tools
            .command("java")
            .unwrap()
            .args([
                "-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0",
                "-cp",
                ".",
                "Main",
            ])
            .current_dir(&folder)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut out = BufReader::new(target.0.stdout.take().unwrap());
    let mut log = String::new();
    out.read_line(&mut log).unwrap();
    let port = log
        .split_whitespace()
        .last()
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let a = json!({"root":ws.root(),"action":"debug","id":"external","engine":"javac","paths":["Main.java"],"points":[{"path":"Main.java","line":4}],"attachPort":port,"exceptions":"off"});
    assert!(host
        .app
        .handle("jvmStart", a.clone(), Some(&ws), |_| false)
        .is_err());
    host.app.handle("jvmStart", a, Some(&ws), |_| true).unwrap();
    host.wait("attached");
    let pause = host.wait("paused");
    assert_eq!(pause["frames"][0]["line"], 4, "{pause}");
    assert!(host
        .app
        .handle(
            "jvmCommand",
            json!({"id":"external","command":"input","text":"unwanted"}),
            None,
            |_| false
        )
        .is_err());
    host.send(json!({"id":"external","command":"exceptions","mode":"uncaught"}));
    host.send(json!({"id":"external","command":"thread","pause":pause["pause"],"thread":pause["threadIndex"]}));
    let other = host.wait("paused");
    assert_eq!(other["thread"], pause["thread"]);
    host.send(json!({"id":"external","command":"stop"}));
    host.finish(130);
    target
        .0
        .stdin
        .take()
        .unwrap()
        .write_all(b"survived\n")
        .unwrap();
    let start = Instant::now();
    while target.0.try_wait().unwrap().is_none() {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "Target still suspended"
        );
        thread::sleep(Duration::from_millis(30));
    }
    out.read_to_string(&mut log).unwrap();
    assert!(
        log.contains("Score: 42") && log.contains("survived"),
        "{log}"
    );
}

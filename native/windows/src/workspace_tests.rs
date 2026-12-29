use super::*;

struct Temp {
    base: PathBuf,
    root: PathBuf,
    bin: PathBuf,
}
impl Temp {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!("impulse-{}", next_id()));
        let root = base.join("Test project λ");
        let bin = base.join("Recovery");
        fs::create_dir_all(&root).unwrap();
        Self { base, root, bin }
    }
    fn project(&self) -> Workspace {
        Workspace::open(&self.root, false, &self.bin).unwrap()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn go(ws: &mut Workspace, action: &str, mut args: Value) -> Reply {
    args["root"] = json!(ws.root());
    ws.request(action, &args)
}

#[test]
fn jvm_index_same_length_replacement() {
    let t = Temp::new();
    let mut ws = t.project();
    fs::write(t.root.join("A.kt"), "class A { val n = 7 }").unwrap();
    let entry = ws.tree().unwrap()["files"][0].clone();
    let first = go(&mut ws, "read", json!({"path":"A.kt"})).unwrap();
    assert!(first["diskStamp"].is_string());
    assert_eq!(first["diskStamp"], entry["diskStamp"]);
    let saved = go(
        &mut ws,
        "save",
        json!({"path":"A.kt","version":first["version"],"text":"class A { val n = 9 }"}),
    )
    .unwrap();
    let second = go(&mut ws, "read", json!({"path":"A.kt"})).unwrap();
    assert_eq!(second["size"], first["size"]);
    assert_ne!(second["diskStamp"], first["diskStamp"]);
    assert_eq!(saved["diskStamp"], second["diskStamp"]);
    assert_eq!(
        saved["diskStamp"],
        ws.tree().unwrap()["files"][0]["diskStamp"]
    );
    assert!(go(
        &mut ws,
        "save",
        json!({"path":"A.kt","version":second["diskStamp"],"text":"unsafe"}),
    )
    .is_err());
}

#[test]
fn scoped_batch_with_a_byte_budget() {
    let t = Temp::new();
    let mut ws = t.project();
    fs::write(t.root.join("A.java"), "class A {}").unwrap();
    fs::write(t.root.join("large.txt"), "é".repeat(550_000)).unwrap();
    let read = go(&mut ws, "read", json!({"path":"A.java"})).unwrap();
    let items = go(
        &mut ws,
        "readBatch",
        json!({"paths":["A.java","../A.java","missing.java","large.txt"]}),
    )
    .unwrap();
    let rows = items["files"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0], read);
    assert!(rows[1]["error"].is_string() && rows[2]["error"].is_string());
    let large = go(
        &mut ws,
        "readBatch",
        json!({"paths":["large.txt","A.java"]}),
    )
    .unwrap();
    assert_eq!(large["files"].as_array().unwrap().len(), 1);
    assert!(go(&mut ws, "readBatch", json!({"paths":[]})).is_err());
    assert!(go(&mut ws, "readBatch", json!({"paths":vec!["A.java";65]})).is_err());
}

#[test]
fn paths_and_scope() {
    let t = Temp::new();
    let mut ws = t.project();
    for bad in [
        ".git/HEAD",
        "../x.md",
        "/tmp/y.txt",
        "x//x.java",
        "x/./y.js",
        "C:/y.kt",
        r"d\z.cradle",
        "x.md:alt",
        "COM1.txt",
        "AUX .rs",
        "con.js",
        "NUL.md",
        "LPT³.md",
        "build/a.xml",
        "node_modules/a.md",
        "secret/.env",
        "p./x.md",
        "local.properties",
        "gradle.properties",
        "a.ps1 ",
        "a\n.md",
    ] {
        assert!(!valid(bad), "{bad:?}");
        assert!(go(
            &mut ws,
            "save",
            json!({"path":bad,"text":"a","version":null})
        )
        .is_err())
    }
    assert!(ws
        .request("read", &json!({"root":t.base,"path":"a.md"}))
        .is_err());
    assert!(go(
        &mut ws,
        "save",
        json!({"path":"bad.exe","version":null,"text":"bad"})
    )
    .is_err());
    assert!(go(&mut ws, "save", json!({"path":"a.md","text":"bad"})).is_err());
    assert!(go(
        &mut ws,
        "save",
        json!({"path":"bad.md","version":null,"text":"a\u{0}b"})
    )
    .is_err());
    assert_eq!(fs::read_dir(&t.root).unwrap().count(), 0);
}

#[test]
fn save_read_reopen_external_change_and_exclusive_creation() {
    let t = Temp::new();
    let mut ws = t.project();
    let rel = "app/Relay.cradle";
    let path = t.root.join(rel);
    let text = "// θ\r\nconst impulse = (x: number) -> number -> x * 2\r\n";
    let first = go(
        &mut ws,
        "save",
        json!({"path":rel,"text":text,"version":null}),
    )
    .unwrap();
    let read = go(&mut ws, "read", json!({"path":rel})).unwrap();
    assert_eq!(read["text"], text);
    assert_eq!(read["version"], first["version"]);
    assert!(go(
        &mut ws,
        "save",
        json!({"path":rel,"text":"lost","version":null})
    )
    .is_err());
    let after = go(
        &mut ws,
        "save",
        json!({"path":rel,"text":"// updated","version":read["version"]}),
    )
    .unwrap();
    fs::write(&path, "// outside").unwrap();
    assert!(go(
        &mut ws,
        "save",
        json!({"path":rel,"text":"lost","version":after["version"]})
    )
    .is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "// outside");
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    let reopened = Workspace::open(&path, true, &t.bin).unwrap();
    assert_eq!(reopened.tree().unwrap()["path"], "Relay.cradle");
    assert_eq!(ws.tree().unwrap()["folders"], json!(["app"]));
}

#[test]
fn subtree_review_and_undo() {
    let t = Temp::new();
    let mut ws = t.project();
    go(&mut ws, "mkdir", json!({"path":"src/app"})).unwrap();
    let path = t.root.join("src/app/Main.kt");
    fs::write(&path, "fun main() = 1").unwrap();
    let first = go(&mut ws, "stat", json!({"path":"src"})).unwrap();
    fs::write(&path, "fun main() = 2").unwrap();
    assert!(go(
        &mut ws,
        "move",
        json!({"path":"src","to":"apps","version":first["version"]})
    )
    .is_err());
    let now = go(&mut ws, "stat", json!({"path":"src"})).unwrap();
    go(
        &mut ws,
        "move",
        json!({"path":"src","to":"apps","version":now["version"]}),
    )
    .unwrap();
    let moved = t.root.join("apps/app/Main.kt");
    assert!(moved.is_file());
    let deleted = go(
        &mut ws,
        "trash",
        json!({"path":"apps","version":now["version"]}),
    )
    .unwrap();
    let undo = json!({"token":deleted["undoToken"]});
    assert!(!moved.exists());
    assert_eq!(fs::read_dir(&t.root).unwrap().count(), 0);
    fs::write(t.root.join("apps"), "occupied").unwrap();
    assert!(go(&mut ws, "restore", undo.clone()).is_err());
    fs::remove_file(t.root.join("apps")).unwrap();
    go(&mut ws, "restore", undo.clone()).unwrap();
    assert!(go(&mut ws, "restore", undo).is_err());
    assert_eq!(fs::read_to_string(moved).unwrap(), "fun main() = 2");
}

#[test]
fn hidden_and_linked_files_rejected() {
    let t = Temp::new();
    let mut ws = t.project();
    fs::create_dir(t.root.join("src")).unwrap();
    fs::write(t.root.join("src/.env"), "do not move").unwrap();
    fs::write(t.root.join("a.md"), "linked").unwrap();
    fs::hard_link(t.root.join("a.md"), t.root.join("b.md")).unwrap();
    assert!(go(&mut ws, "stat", json!({"path":"src"})).is_err());
    assert!(go(&mut ws, "read", json!({"path":"b.md"})).is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&t.base, t.root.join("outside")).unwrap();
        assert!(go(
            &mut ws,
            "save",
            json!({"path":"outside/z.txt","text":"x","version":null})
        )
        .is_err());
        assert!(!t.base.join("z.txt").exists());
    }
    let list = ws.tree().unwrap();
    assert_eq!(list["folders"], json!(["src"]));
    assert!(!list.to_string().contains(".env"))
}

#[test]
fn same_file_cannot_be_overwritten_on_move_or_restore() {
    let t = Temp::new();
    let mut ws = t.project();
    fs::write(t.root.join("a.txt"), "original").unwrap();
    fs::write(t.root.join("b.txt"), "second").unwrap();
    let request = json!({"path":"a.txt","to":"b.txt","version":version("original")});
    assert!(go(&mut ws, "move", request.clone()).is_err());
    let result = go(&mut ws, "trash", request).unwrap();
    let key = result["undoToken"].as_str().unwrap();
    fs::write(t.bin.join(key).join("a.txt"), "changed outside").unwrap();
    assert!(go(&mut ws, "restore", json!({"token":key})).is_err());
    assert_eq!(fs::read_to_string(t.root.join("b.txt")).unwrap(), "second");
}

#[test]
fn shell_opens_folder_or_file_and_reports_invalid_arguments() {
    let t = Temp::new();
    let path = t.root.join("A file.cradle");
    let open = |arg: &Path| Workspace::from_argument(arg, &t.bin);
    assert!(open(&path).is_err());
    fs::write(&path, "const speed = 4").unwrap();
    assert_eq!(open(&t.root).unwrap().tree().unwrap()["path"], "");
    let listing = open(&path).unwrap().tree().unwrap();
    assert_eq!(listing["path"], "A file.cradle");
    assert_eq!(listing["files"].as_array().unwrap().len(), 1);
    for name in [".hidden.cradle", "image.png", "private.env"] {
        let file = t.root.join(name);
        fs::write(&file, "ignored").unwrap();
        assert!(open(&file).is_err());
    }
    #[cfg(unix)]
    {
        let link = t.root.join("shortcut.cradle");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(open(&link).is_err());
    }
}

#[test]
fn new_only_export_never_replaces_existing_binary_data() {
    let tmp = Temp::new();
    let dest = tmp.root.join("Services copy.sqlite");
    let data = b"SQLite format 3\0\x80\xff";
    replace_with(&dest, data, None).unwrap();
    assert!(replace_with(&dest, b"changed", None).is_err());
    assert_eq!(fs::read(&dest).unwrap(), data);
    assert_eq!(fs::read_dir(&tmp.root).unwrap().count(), 1);
}

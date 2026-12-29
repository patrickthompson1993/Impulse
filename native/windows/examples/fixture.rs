// SPDX-License-Identifier: Apache-2.0
//! Line-based transport for the browser integration test only. No network,
//! shell or chooser. All requests are scoped to an explicit temporary project.
#[path = "../src/workspace.rs"]
mod workspace;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::PathBuf,
};
use workspace::{field, Workspace};

fn main() {
    let base = PathBuf::from(std::env::args_os().nth(1).expect("test directory"));
    assert!(base
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("impulse-windows-test-"));
    std::env::set_current_dir(&base).unwrap();
    let self_dir =
        Workspace::from_argument(std::path::Path::new("."), &base.join("Recovery")).unwrap();
    assert_eq!(
        self_dir.root().canonicalize().unwrap(),
        base.canonicalize().unwrap()
    );
    drop(self_dir);
    let mut ws = Workspace::from_argument(
        std::path::Path::new("Project Space/Hello.cradle"),
        &base.join("Recovery"),
    )
    .unwrap();
    assert_eq!(
        ws.root().canonicalize().unwrap(),
        base.join("Project Space").canonicalize().unwrap()
    );
    for line in io::stdin().lock().lines() {
        let input: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let args = &input["args"];
        let result = match field(&input, "op").unwrap() {
            "workspace" if args.get("root").is_none() => ws.tree(),
            "openFile" | "openFolder" | "appearance" | "title" | "shortcuts" => Ok(Value::Null),
            op => ws.request(op, args),
        };
        let id = &input["id"];
        let output = match result {
            Ok(data) => json!({"id":id, "value":data}),
            Err(e) => json!({"id":id, "error":e}),
        };
        println!("{output}");
        io::stdout().flush().unwrap();
    }
}

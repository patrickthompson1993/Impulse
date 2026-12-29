//! File boundary shared by the desktop shell and its executable tests.
//! The renderer refers to the folder chosen in the native picker by its root.
//! It cannot grant itself a new folder or open an arbitrary absolute path.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

const MAX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_FILES: usize = 50_000;
const MAX_ENTRIES: usize = 200_000;
const CHANGED: &str =
    "This item changed on disk. Refresh the project and compare it with your edits.";
const BAD_PATH: &str =
    "Choose a visible, relative project path without reserved names, links or hidden folders.";
static SEQ: AtomicU64 = AtomicU64::new(0);

pub type Reply = Result<Value, String>;

pub fn field<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing {key}."))
}

fn error(e: io::Error) -> String {
    e.to_string()
}

fn visible(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 255
        || name.starts_with('.')
        || name.ends_with([' ', '.'])
        || name
            .chars()
            .any(|c| c.is_control() || r#"/\:*?"<>|"#.contains(c))
    {
        return false;
    }
    let name = name.to_ascii_lowercase();
    let stem = name.split('.').next().unwrap_or_default().trim_end();
    if matches!(stem, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$") {
        return false;
    }
    for prefix in ["com", "lpt"] {
        if name.starts_with(prefix)
            && matches!(
                stem.strip_prefix(prefix),
                Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            )
        {
            return false;
        }
    }
    !matches!(
        name.as_str(),
        "node_modules"
            | "target"
            | "deriveddata"
            | "__pycache__"
            | "vendor"
            | "build"
            | "out"
            | "local.properties"
            | "gradle.properties"
    )
}

pub(crate) fn source(path: &str) -> bool {
    matches!(
        Path::new(path)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "cradle"
            | "json"
            | "md"
            | "txt"
            | "html"
            | "css"
            | "js"
            | "mjs"
            | "ts"
            | "svg"
            | "java"
            | "kt"
            | "kts"
            | "gradle"
            | "xml"
            | "toml"
            | "properties"
            | "groovy"
            | "cjs"
            | "jsx"
            | "tsx"
            | "yaml"
            | "yml"
            | "sql"
            | "http"
            | "rest"
            | "rs"
            | "swift"
            | "py"
            | "rb"
            | "sh"
            | "ps1"
    )
}

pub(crate) fn valid(path: &str) -> bool {
    path.len() <= 1024 && path.split('/').count() <= 48 && path.split('/').all(visible)
}

#[cfg(windows)]
fn ordinary(meta: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // Hidden, system, reparse points (including junctions) and offline files.
    meta.file_attributes() & (2 | 4 | 0x400 | 0x1000) == 0
}
#[cfg(not(windows))]
fn ordinary(meta: &Metadata) -> bool {
    !meta.is_symlink()
}

/// On Windows each directory remains open without FILE_SHARE_DELETE while
/// its descendants are accessed. Never traverse a reparse point.
pub(crate) fn pinned(path: &Path, directory: bool) -> Result<File, String> {
    let meta = fs::symlink_metadata(path).map_err(error)?;
    if !ordinary(&meta)
        || if directory {
            !meta.is_dir()
        } else {
            !meta.is_file()
        }
    {
        return Err(BAD_PATH.into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::*;
        options
            .share_mode(if directory {
                FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0
            } else {
                FILE_SHARE_READ.0
            })
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_BACKUP_SEMANTICS.0);
    }
    let file = options.open(path).map_err(error)?;
    let meta = file.metadata().map_err(error)?;
    if !ordinary(&meta) || meta.is_dir() != directory {
        return Err(BAD_PATH.into());
    }
    if !directory {
        #[cfg(windows)]
        let links = unsafe {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::*};
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)
                .map_err(|e| e.to_string())?;
            info.nNumberOfLinks
        };
        #[cfg(unix)]
        let links = {
            use std::os::unix::fs::MetadataExt;
            meta.nlink()
        };
        if links != 1 {
            return Err("A file with multiple hard links cannot be edited.".into());
        }
    }
    Ok(file)
}

// A cache hit is useful only when we have both a stable file identity and
// change information. A directory timestamp alone can miss a replacement.
// Never substitute this metadata for the version checked by replace_with.
#[cfg(windows)]
fn disk_stamp(file: &File) -> Option<String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::*};
    let handle = HANDLE(file.as_raw_handle());
    let mut identity = BY_HANDLE_FILE_INFORMATION::default();
    let mut info = FILE_BASIC_INFO::default();
    // SAFETY: both buffers are exactly the size of the Win32 structures and
    // the borrowed File owns the handle until both calls have finished.
    unsafe {
        GetFileInformationByHandle(handle, &mut identity).ok()?;
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut info as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
        .ok()?;
    }
    if info.ChangeTime <= 0
        || info.LastWriteTime <= 0
        || (identity.nFileIndexLow == 0 && identity.nFileIndexHigh == 0)
    {
        return None;
    }
    Some(format!(
        "{}:{}:{}:{}:{}:{}:{}:{}",
        identity.dwVolumeSerialNumber,
        identity.nFileIndexHigh,
        identity.nFileIndexLow,
        identity.nFileSizeHigh,
        identity.nFileSizeLow,
        info.CreationTime,
        info.LastWriteTime,
        info.ChangeTime
    ))
}

#[cfg(unix)]
fn disk_stamp(file: &File) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    Some(format!(
        "{}:{}:{}:{}:{}:{}:{}",
        meta.dev(),
        meta.ino(),
        meta.len(),
        meta.mtime(),
        meta.mtime_nsec(),
        meta.ctime(),
        meta.ctime_nsec()
    ))
}

fn jvm_source(path: &str) -> bool {
    path.rsplit('/').next() == Some("pom.xml")
        || path.rsplit_once('.').is_some_and(|(_, extension)| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "java" | "kt" | "kts" | "gradle"
            )
        })
}

fn read_snapshot(path: &Path) -> Result<(String, Option<String>), String> {
    let input = pinned(path, false)?;
    if input.metadata().map_err(error)?.len() > MAX_BYTES {
        return Err("Choose a text file up to 4 MB.".into());
    }
    let before = disk_stamp(&input);
    let mut text = String::new();
    (&input)
        .take(MAX_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|_| "Choose a UTF-8 text file.")?;
    if text.len() > MAX_BYTES as usize || text.contains('\0') {
        return Err("Choose UTF-8 text up to 4 MB.".into());
    }
    if before != disk_stamp(&input) {
        return Err(CHANGED.into());
    }
    Ok((text, before))
}

fn read_file(path: &Path) -> Result<String, String> {
    read_snapshot(path).map(|p| p.0)
}
pub(crate) fn version(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn next_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    format!(
        "{:x}-{:x}-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// Keep partial writes out of the project. A new name must be unoccupied
/// even if another program creates it while the temporary file is written.
pub fn replace_with(path: &Path, bytes: &[u8], expected: Option<&str>) -> Result<(), String> {
    let temp = path.with_file_name(format!(".impulse-{}.tmp", next_id()));
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(error)?;
    let result = (|| {
        out.write_all(bytes)
            .and_then(|_| out.sync_all())
            .map_err(error)?;
        drop(out);
        if let Some(before) = expected {
            if version(&read_file(path)?) != before {
                return Err(CHANGED.into());
            }
            fs::rename(&temp, path).map_err(error)
        } else {
            fs::hard_link(&temp, path).map_err(|e| {
                if e.kind() == io::ErrorKind::AlreadyExists {
                    CHANGED.into()
                } else {
                    error(e)
                }
            })?;
            fs::remove_file(&temp).map_err(error)
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[derive(Default)]
struct Listing {
    files: Vec<Value>,
    dirs: Vec<String>,
    seen: usize,
    truncated: bool,
}

impl Listing {
    fn scan(&mut self, base: &Path, prefix: &str) -> Result<(), String> {
        let _guard = pinned(base, true)?;
        for entry in fs::read_dir(base).map_err(error)? {
            if self.truncated || self.seen >= MAX_ENTRIES || self.files.len() >= MAX_FILES {
                self.truncated = true;
                break;
            }
            self.seen += 1;
            let Ok(entry) = entry else { continue };
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let path = format!("{prefix}{name}");
            if !valid(&path) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if !ordinary(&meta) {
                continue;
            }
            if meta.is_dir() {
                self.dirs.push(path.clone());
                if self.scan(&entry.path(), &format!("{path}/")).is_err() {
                    self.truncated = true;
                }
            } else if meta.is_file() && meta.len() <= MAX_BYTES && source(&path) {
                let mut row = json!({"path":path,"size":meta.len()});
                if jvm_source(&path) {
                    if let Ok(file) = pinned(&entry.path(), false) {
                        row["diskStamp"] = json!(disk_stamp(&file));
                    }
                }
                self.files.push(row);
            }
        }
        Ok(())
    }
}

struct Saved {
    from: String,
    stored: PathBuf,
    version: String,
}

pub struct Workspace {
    root: PathBuf,
    _root_guard: File,
    recovery: PathBuf,
    selected: String,
    undo: HashMap<String, Saved>,
}

#[cfg(windows)]
pub(crate) fn local_drive(path: &Path) -> Result<(), String> {
    use std::path::{Component, Prefix};
    if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    {
        return Err("Open a project on a local Windows drive.".into());
    }
    Ok(())
}

impl Workspace {
    /// Command-line paths may be relative to the launching shell. Resolve
    /// only this native argument, never a path supplied by the web editor.
    pub fn from_argument(arg: &Path, recovery: &Path) -> Result<Self, String> {
        let path = std::path::absolute(arg).map_err(error)?;
        #[cfg(windows)]
        local_drive(&path)?;
        let info = fs::symlink_metadata(&path).map_err(error)?;
        if !ordinary(&info) || !(info.is_dir() || info.is_file()) {
            return Err(BAD_PATH.into());
        }
        Self::open(&path, info.is_file(), recovery)
    }

    pub fn open(chosen: &Path, file: bool, recovery: &Path) -> Result<Self, String> {
        if !chosen.is_absolute() {
            return Err(BAD_PATH.into());
        }
        let (dir, mut selected) = if file {
            (
                chosen.parent().ok_or(BAD_PATH)?,
                chosen
                    .file_name()
                    .and_then(|s| s.to_str())
                    .ok_or(BAD_PATH)?
                    .to_owned(),
            )
        } else {
            (chosen, String::new())
        };
        if dir.parent().is_none()
            || !visible(dir.file_name().and_then(|s| s.to_str()).ok_or(BAD_PATH)?)
        {
            return Err(BAD_PATH.into());
        }
        #[cfg(windows)]
        local_drive(dir)?;
        let guard = pinned(dir, true)?;
        if file {
            if !valid(&selected) || !source(&selected) {
                return Err(BAD_PATH.into());
            }
            read_file(chosen)?;
            // Keep the spelling from the directory entry when the shell
            // supplied a differently cased name on a case-insensitive disk.
            // Resolve the basename only. Keep the approved root unchanged.
            if let Ok(stored) = fs::canonicalize(chosen) {
                if let Some(name) = stored.file_name().and_then(|s| s.to_str()) {
                    if name.eq_ignore_ascii_case(&selected) {
                        selected = name.to_owned();
                    }
                }
            }
        }
        Ok(Self {
            root: dir.to_owned(),
            _root_guard: guard,
            recovery: recovery.to_owned(),
            selected,
            undo: HashMap::new(),
        })
    }
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn verify(&self, args: &Value) -> Result<(), String> {
        if Some(field(args, "root")?) != self.root.to_str() {
            return Err("This request belongs to a different project.".into());
        }
        Ok(())
    }

    pub fn tree(&self) -> Reply {
        let mut list = Listing::default();
        list.scan(&self.root, "")?;
        if !self.selected.is_empty() && !list.files.iter().any(|f| f["path"] == self.selected) {
            let file = self.root.join(&self.selected);
            if let Ok((text, stamp)) = read_snapshot(&file) {
                list.files
                    .push(json!({"path":self.selected,"size":text.len(),"diskStamp":stamp}));
            }
        }
        list.files
            .sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
        list.dirs.sort();
        Ok(
            json!({"root":self.root,"name":self.root.file_name().and_then(|s|s.to_str()),"path":self.selected,"files":list.files,"folders":list.dirs,"truncated":list.truncated}),
        )
    }

    /// Hold every directory until the entire operation completes.
    fn resolve(&self, relative: &str, create: bool) -> Result<(PathBuf, Vec<File>), String> {
        if !valid(relative) {
            return Err(BAD_PATH.into());
        }
        let mut parts = relative.split('/').peekable();
        let mut guards = Vec::new();
        let mut path = self.root.clone();
        while let Some(name) = parts.next() {
            path.push(name);
            if parts.peek().is_some() {
                if create && !path.try_exists().map_err(error)? {
                    fs::create_dir(&path).map_err(error)?;
                }
                guards.push(pinned(&path, true)?);
            }
        }
        Ok((path, guards))
    }
    pub fn request(&mut self, op: &str, args: &Value) -> Reply {
        self.verify(args)?;
        if op == "workspace" {
            return self.tree();
        }
        if op == "restore" {
            return self.restore(field(args, "token")?);
        }
        if op == "readBatch" {
            let paths = args["paths"]
                .as_array()
                .filter(|items| (1..=64).contains(&items.len()))
                .ok_or("Read between 1 and 64 files at a time.")?;
            let mut files = Vec::with_capacity(paths.len());
            let mut size = 0;
            for item in paths {
                let rel = item.as_str().ok_or(BAD_PATH)?;
                let data = json!({"root":args["root"],"path":rel});
                let result = self
                    .request("read", &data)
                    .unwrap_or_else(|message| json!({"path":rel,"error":message}));
                let bytes = result["text"].as_str().map_or(0, str::len);
                if !files.is_empty() && size + bytes > 1_048_576 {
                    break;
                }
                size += bytes;
                files.push(result);
                if size >= 1_048_576 {
                    break;
                }
            }
            return Ok(json!({"files":files}));
        }
        let rel = field(args, "path")?;
        if matches!(op, "read" | "save") && !source(rel) {
            return Err("Choose a supported text file.".into());
        }
        let creating = op == "save" && args.get("version") == Some(&Value::Null);
        let (path, _guards) = self.resolve(rel, creating || op == "mkdir")?;
        match op {
            "read" => {
                let (text, stamp) = read_snapshot(&path)?;
                Ok(
                    json!({"path":rel,"version":version(&text),"text":text,"size":text.len(),"diskStamp":stamp}),
                )
            }
            "save" => {
                let text = field(args, "text")?;
                if text.len() as u64 > MAX_BYTES || text.contains('\0') {
                    return Err("Save UTF-8 text up to 4 MB.".into());
                }
                let expected = if creating {
                    None
                } else {
                    Some(field(args, "version")?)
                };
                if expected.is_some() && path.metadata().map_err(error)?.permissions().readonly() {
                    return Err("This file is read-only.".into());
                }
                replace_with(&path, text.as_bytes(), expected)?;
                let mut saved = json!({"version":version(text),"size":text.len()});
                if jvm_source(rel) {
                    if let Ok((current, stamp)) = read_snapshot(&path) {
                        if current == text {
                            saved["diskStamp"] = json!(stamp);
                        }
                    }
                }
                Ok(saved)
            }
            "mkdir" => {
                fs::create_dir(&path).map_err(error)?;
                self.tree()
            }
            "stat" | "move" | "trash" => {
                let rev = inspect(&path)?;
                if op == "stat" {
                    return Ok(json!({"version":rev}));
                }
                if rev != field(args, "version")? {
                    return Err(CHANGED.into());
                }
                if op == "move" {
                    let new = field(args, "to")?;
                    let (dest, _dest_guards) = self.resolve(new, false)?;
                    if path.is_file() && !source(new) {
                        return Err(BAD_PATH.into());
                    }
                    move_to(&path, &dest)?;
                    if self.selected == rel || self.selected.starts_with(&format!("{rel}/")) {
                        self.selected = self.selected.replacen(rel, new, 1)
                    }
                    self.tree()
                } else {
                    let id = next_id();
                    let bin = &self.recovery;
                    if bin.starts_with(&self.root) {
                        return Err("Choose a project outside the Impulse data directory.".into());
                    }
                    if !bin.try_exists().map_err(error)? {
                        fs::create_dir_all(bin).map_err(error)?
                    }
                    let _guard = pinned(bin, true)?;
                    let batch = bin.join(&id);
                    fs::create_dir(&batch).map_err(error)?;
                    let _batch = pinned(&batch, true)?;
                    let dest = batch.join(path.file_name().ok_or(BAD_PATH)?);
                    move_to(&path, &dest)?;
                    self.undo.insert(
                        id.clone(),
                        Saved {
                            from: rel.into(),
                            stored: dest,
                            version: rev,
                        },
                    );
                    let mut v = self.tree()?;
                    v["undoToken"] = json!(id);
                    Ok(v)
                }
            }
            _ => Err("This version of Impulse does not support that action.".into()),
        }
    }
    fn restore(&mut self, id: &str) -> Reply {
        let item = self.undo.get(id).ok_or("This undo action has expired.")?;
        let (dest, _guards) = self.resolve(&item.from, false)?;
        let _guard = pinned(item.stored.parent().ok_or(BAD_PATH)?, true)?;
        if inspect(&item.stored)? != item.version {
            return Err(CHANGED.into());
        }
        move_to(&item.stored, &dest)?;
        drop(_guard);
        let _ = fs::remove_dir(item.stored.parent().ok_or(BAD_PATH)?);
        self.undo.remove(id);
        self.tree()
    }
}

fn move_to(from: &Path, to: &Path) -> Result<(), String> {
    if fs::symlink_metadata(to).is_ok() {
        return Err("The destination is occupied.".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{core::PCWSTR, Win32::Storage::FileSystem::MoveFileW};
        let a: Vec<_> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let b: Vec<_> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe { MoveFileW(PCWSTR(a.as_ptr()), PCWSTR(b.as_ptr())) }.map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    fs::rename(from, to).map_err(error)
}

/// A folder move or removal must never include unseen files.
fn inspect(path: &Path) -> Result<String, String> {
    fn walk(
        path: &Path,
        depth: usize,
        remaining: &mut usize,
        bytes: &mut usize,
    ) -> Result<String, String> {
        if depth > 48 || *remaining == 0 {
            return Err("Choose a smaller folder.".into());
        }
        *remaining -= 1;
        let meta = fs::symlink_metadata(path).map_err(error)?;
        if !ordinary(&meta) {
            return Err(BAD_PATH.into());
        }
        if meta.is_file() {
            if !source(path.to_str().ok_or(BAD_PATH)?) {
                return Err(BAD_PATH.into());
            }
            let text = read_file(path)?;
            *bytes = bytes
                .checked_sub(text.len())
                .ok_or("Choose a smaller folder.")?;
            return Ok(version(&text));
        }
        let _guard = pinned(path, true)?;
        let mut items = Vec::new();
        for entry in fs::read_dir(path).map_err(error)? {
            let entry = entry.map_err(error)?;
            let name = entry.file_name().into_string().map_err(|_| BAD_PATH)?;
            if !visible(&name) {
                return Err(
                    "This folder contains hidden or excluded items. Move it in your file manager."
                        .into(),
                );
            }
            items.push((name, walk(&entry.path(), depth + 1, remaining, bytes)?))
        }
        items.sort();
        Ok(version(
            &serde_json::to_string(&items).map_err(|e| e.to_string())?,
        ))
    }
    walk(path, 0, &mut 5000, &mut (64 * 1024 * 1024))
}

#[cfg(test)]
#[path = "workspace_tests.rs"]
mod tests;

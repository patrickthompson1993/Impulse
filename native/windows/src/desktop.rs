// SPDX-License-Identifier: Apache-2.0
//! Win32 owns windows, native grants, file pickers and the message pump.
//! One background queue serializes file operations without stalling input.
use super::{
    jvm::{
        profile::{Profiles, Target},
        Jvm,
    },
    watch::Watch,
    webview::{self, Fallible},
    workspace::{field, replace_with, Reply, Workspace},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
};
use webview2_com::{take_pwstr, Microsoft::Web::WebView2::Win32::*};
use windows::{
    core::{w, HRESULT, HSTRING, PCWSTR},
    Win32::{
        Foundation::*,
        Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE},
        System::{Com::*, LibraryLoader::GetModuleHandleW},
        UI::{Shell::*, WindowsAndMessaging::*},
    },
};

const ROUTE: u32 = WM_APP + 61;
const RETURN: u32 = WM_APP + 62;
const PICK_TARGET: u32 = WM_APP + 63;
struct ProfileChoice {
    targets: Vec<Target>,
    seconds: u64,
    send: mpsc::Sender<Option<Target>>,
}

thread_local! {
    static VIEW:RefCell<Option<ICoreWebView2Controller>>=const{RefCell::new(None)};
    static INBOX:RefCell<VecDeque<String>>=const{RefCell::new(VecDeque::new())};
    static JOBS:RefCell<Option<mpsc::SyncSender<Job>>>=const{RefCell::new(None)};
    static EVENTS:RefCell<Option<mpsc::Receiver<String>>>=const{RefCell::new(None)};
    static PROFILE_PICKER:RefCell<Option<mpsc::Receiver<ProfileChoice>>>=const{RefCell::new(None)};
    static CLOSING:Cell<bool>=const{Cell::new(false)};
}

fn view() -> Option<ICoreWebView2Controller> {
    VIEW.with(|x| x.borrow().clone())
}
fn send(s: &str) -> bool {
    view().is_some_and(|v| unsafe {
        v.CoreWebView2()
            .and_then(|web| web.PostWebMessageAsJson(&HSTRING::from(s)))
            .is_ok()
    })
}
fn response(id: u64, result: Reply) -> String {
    match result {
        Ok(value) => json!({"id":id,"value":value}),
        Err(error) => json!({"id":id,"error":error}),
    }
    .to_string()
}

pub fn enqueue(hwnd: HWND, raw: String) {
    INBOX.with(|q| q.borrow_mut().push_back(raw));
    unsafe {
        let _ = PostMessageW(Some(hwnd), ROUTE, WPARAM(0), LPARAM(0));
    }
}

struct Job {
    id: u64,
    op: String,
    args: Value,
    chosen: Option<PathBuf>,
}

fn execute(job: Job, project: &mut Option<Workspace>, recovery: &Path) -> Reply {
    let Job {
        op, args, chosen, ..
    } = job;
    match op.as_str() {
        "openFolder" | "openFile" => {
            let Some(path) = chosen else {
                return Ok(Value::Null);
            };
            let ws = Workspace::open(&path, op == "openFile", recovery)?;
            let listing = ws.tree()?;
            *project = Some(ws);
            Ok(listing)
        }
        "export" => {
            let Some(path) = chosen else {
                return Ok(json!(false));
            };
            let bytes = STANDARD
                .decode(field(&args, "base64")?)
                .map_err(|_| "The exported data was incomplete.")?;
            if fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file() || m.is_symlink()) {
                return Err("Choose a regular file.".into());
            }
            if args.get("newOnly").and_then(Value::as_bool) == Some(true) {
                // A Save As dialog may let the user select an existing file.
                // The new-file path must still fail if the name is occupied.
                replace_with(&path, &bytes, None)?;
                return Ok(json!(true));
            }
            let temp = path.with_file_name(format!(
                ".impulse-export-{}-{}.tmp",
                std::process::id(),
                job.id
            ));
            use std::io::Write;
            let mut out = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temp)
                .map_err(|e| e.to_string())?;
            let result = out.write_all(&bytes).and_then(|_| out.sync_all());
            drop(out);
            if let Err(e) = result.and_then(|_| fs::rename(&temp, path)) {
                let _ = fs::remove_file(temp);
                return Err(e.to_string());
            }
            Ok(json!(true))
        }
        "forgetWorkspace" => {
            if let Some(ws) = project.as_ref() {
                ws.verify(&args)?
            }
            *project = None;
            Ok(Value::Null)
        }
        "workspace" if args.get("root").is_none() => {
            project.as_ref().map_or(Ok(Value::Null), Workspace::tree)
        }
        _ => project
            .as_mut()
            .ok_or("Choose a project folder first.")?
            .request(&op, &args),
    }
}

fn worker(hwnd: HWND, data: &Path) {
    let (tx, rx) = mpsc::sync_channel::<Job>(256);
    let (events, replies) = mpsc::channel();
    let window = hwnd.0 as usize;
    let recovery = data.join("Recovery");
    let builds = data.join("Builds");
    let mut profiles = Profiles::new(data.join("Profiles"));
    let (choices, profile_picker) = mpsc::channel::<ProfileChoice>();
    PROFILE_PICKER.with(|s| s.replace(Some(profile_picker)));
    let initial = std::env::args_os().nth(1).map(PathBuf::from);
    JOBS.with(|slot| slot.replace(Some(tx)));
    EVENTS.with(|slot| slot.replace(Some(replies)));
    thread::spawn(move || {
        let (mut project, mut launch_error) = match initial
            .map(|arg| Workspace::from_argument(&arg, &recovery))
            .transpose()
        {
            Ok(ws) => (ws, None),
            Err(reason) => (None, Some(reason)),
        };
        let start_watch = |ws: &Workspace| {
            let sender = events.clone();
            Watch::start(ws.root(), move |data| {
                sender.send(data).is_ok()
                    && unsafe {
                        PostMessageW(Some(HWND(window as *mut _)), RETURN, WPARAM(0), LPARAM(0))
                    }
                    .is_ok()
            })
        };
        let mut _watch = project.as_ref().map(start_watch);
        let writer = events.clone();
        let mut jvm = Jvm::new(builds, move |detail| {
            writer
                .send(json!({"event":"impulse-jvm","detail":detail}).to_string())
                .is_ok()
                && unsafe {
                    PostMessageW(Some(HWND(window as *mut _)), RETURN, WPARAM(0), LPARAM(0))
                }
                .is_ok()
        });
        while let Ok(job) = rx.recv() {
            let id = job.id;
            if matches!(job.op.as_str(), "profile" | "jvmInspect") {
                let output = events.clone();
                let reply = move |result| {
                    if output.send(response(id, result)).is_ok() {
                        unsafe {
                            let _ = PostMessageW(
                                Some(HWND(window as *mut _)),
                                RETURN,
                                WPARAM(0),
                                LPARAM(0),
                            );
                        }
                    }
                };
                if job.op == "profile" {
                    let selector = choices.clone();
                    profiles.request(
                        job.args,
                        job.chosen,
                        move |targets, seconds| {
                            let (send, choice) = mpsc::channel();
                            selector
                                .send(ProfileChoice {
                                    targets,
                                    seconds,
                                    send,
                                })
                                .ok()?;
                            unsafe {
                                PostMessageW(
                                    Some(HWND(window as *mut _)),
                                    PICK_TARGET,
                                    WPARAM(0),
                                    LPARAM(0),
                                )
                            }
                            .ok()?;
                            choice.recv().ok().flatten()
                        },
                        reply,
                    );
                } else {
                    jvm.inspect(job.args, project.as_ref(), reply)
                }
                continue;
            }
            let change = matches!(
                job.op.as_str(),
                "openFile" | "openFolder" | "forgetWorkspace"
            );
            let startup = job.op == "workspace" && job.args.get("root").is_none();
            let error = if startup { launch_error.take() } else { None };
            let result = match error {
                Some(reason) => Err(reason),
                None if matches!(job.op.as_str(),"jvmTools"|"jvmStart"|"jvmCommand") =>
                    jvm.handle(&job.op,job.args,project.as_ref(),|title| unsafe {
                        let prompt=HSTRING::from(format!("Allow JVM tools to run code from\n\n{title}\n\nBuild scripts, wrappers, dependencies and programs can read or change your files and access the network. Only allow a project you trust.\n\nThis decision lasts until the folder closes. In-memory examples ask on each launch."));
                        MessageBoxW(Some(HWND(window as *mut _)),&prompt,w!("Trust this project?  ·  Impulse"),
                            MB_YESNO|MB_DEFBUTTON2|MB_ICONWARNING)==IDYES
                    }),
                None => execute(job, &mut project, &recovery),
            };
            if change && result.is_ok() {
                profiles.reset();
                jvm.reset();
                _watch = project.as_ref().map(start_watch);
            }
            let payload = response(id, result);
            if events.send(payload).is_err() {
                break;
            }
            if unsafe { PostMessageW(Some(HWND(window as *mut _)), RETURN, WPARAM(0), LPARAM(0)) }
                .is_err()
            {
                break;
            }
        }
    });
}

// Only the native UI sees the local JVM list. Recheck process identity
// in the JDK worker after the user has selected and confirmed a JVM.
unsafe fn choose_target(hwnd: HWND, pick: &ProfileChoice) -> Option<Target> {
    let menu = CreatePopupMenu().ok()?;
    let selected = (|| {
        let heading = if pick.seconds == 0 {
            "Inspect a local Java heap"
        } else {
            "Record a local Java process"
        };
        AppendMenuW(menu, MF_STRING | MF_DISABLED, 0, &HSTRING::from(heading)).ok()?;
        AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null()).ok()?;
        for (index, t) in pick.targets.iter().enumerate() {
            let line = HSTRING::from(format!("{}   ·   PID {}", t.name, t.pid));
            AppendMenuW(menu, MF_STRING, index + 1, &line).ok()?;
        }
        let mut pos = POINT::default();
        GetCursorPos(&mut pos).ok()?;
        let _ = SetForegroundWindow(hwnd);
        let n = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_NONOTIFY,
            pos.x,
            pos.y,
            None,
            hwnd,
            None,
        )
        .0;
        (n > 0)
            .then(|| pick.targets.get(n as usize - 1).cloned())
            .flatten()
    })();
    let _ = DestroyMenu(menu);
    let target = selected?;
    let message = if pick.seconds == 0 {
        format!("Count objects in {} (PID {})?\n\nThis may briefly pause the application. The report contains class names and shallow byte counts. No object contents are read.", target.name,target.pid)
    } else {
        format!("Record {} (PID {}) for {} seconds?\n\nImpulse will start a temporary Flight Recording with method names, allocations, thread activity and timings. The application keeps running.",target.name,target.pid,pick.seconds)
    };
    (MessageBoxW(
        Some(hwnd),
        &HSTRING::from(message),
        w!("Profiler  ·  Impulse"),
        MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
    ) == IDYES)
        .then_some(target)
}

unsafe fn picker(
    hwnd: HWND,
    op: &str,
    name: Option<&str>,
) -> windows::core::Result<Option<PathBuf>> {
    let save = op == "export";
    let class = if save {
        &FileSaveDialog
    } else {
        &FileOpenDialog
    };
    let dialog: IFileDialog = CoCreateInstance(class, None, CLSCTX_INPROC_SERVER)?;
    let flags = match op {
        "openFolder" => FOS_PICKFOLDERS,
        "export" => FOS_OVERWRITEPROMPT,
        _ => FOS_FILEMUSTEXIST,
    };
    dialog.SetOptions(
        dialog.GetOptions()?
            | flags
            | FOS_FORCEFILESYSTEM
            | FOS_PATHMUSTEXIST
            | FOS_NOCHANGEDIR
            | FOS_DONTADDTORECENT
            | FOS_NODEREFERENCELINKS,
    )?;
    if save {
        let suggestion = name
            .filter(|n| !n.contains(['/', '\\', ':', '\0']) && n.len() < 256)
            .unwrap_or("Impulse.txt");
        dialog.SetFileName(&HSTRING::from(suggestion))?;
    }
    dialog.SetTitle(match op {
        "openFolder" => w!("Open project folder"),
        "export" => w!("Save a copy"),
        "heap" => w!("Analyze a local .hprof heap dump up to 256 MiB"),
        "open" => w!("Open a local .jfr recording up to 96 MiB"),
        _ => w!("Open in Impulse"),
    })?;
    if let Err(e) = dialog.Show(Some(hwnd)) {
        if e.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
            return Ok(None);
        }
        return Err(e);
    }
    let path = take_pwstr(dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?);
    Ok(Some(PathBuf::from(path)))
}

unsafe fn ask_close(hwnd: HWND, clean: bool) {
    if !CLOSING.with(|c| c.replace(false)) {
        return;
    }
    let _ = KillTimer(Some(hwnd), 1);
    if clean
        || MessageBoxW(
            Some(hwnd),
            w!("Close Impulse and discard unsaved edits?"),
            w!("Impulse for Cradle"),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
        ) == IDYES
    {
        let _ = DestroyWindow(hwnd);
    }
}

unsafe fn route(hwnd: HWND, raw: String) {
    let Ok(mut message) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(id) = message["id"].as_u64() else {
        return;
    };
    let Ok(op) = field(&message, "op").map(str::to_owned) else {
        return;
    };
    let args = message["args"].take();
    if op == "confirmClose" {
        if id == 0 {
            ask_close(hwnd, args["clean"] == true);
        }
        return;
    }
    if id == 0 {
        return;
    }
    if op == "title" {
        if let Some(title) = args["title"].as_str() {
            let clean: String = title
                .chars()
                .filter(|c| !c.is_control())
                .take(500)
                .collect();
            let _ = SetWindowTextW(hwnd, &HSTRING::from(clean));
        }
        send(&response(id, Ok(Value::Null)));
        return;
    }
    if op == "shortcuts" || op == "appearance" {
        if op == "appearance" {
            let dark: i32 = (args["mode"] != "light") as i32;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark as *const _ as *const _,
                4,
            );
        }
        send(&response(id, Ok(Value::Null)));
        return;
    }
    let grant = match op.as_str() {
        "openFile" | "openFolder" | "export" => Some(op.as_str()),
        "profile" => args["action"]
            .as_str()
            .filter(|s| matches!(*s, "heap" | "open")),
        _ => None,
    };
    let chosen = if let Some(kind) = grant {
        match picker(hwnd, kind, args["name"].as_str()) {
            Ok(path) => path,
            Err(e) => {
                send(&response(id, Err(e.to_string())));
                return;
            }
        }
    } else {
        None
    };
    let queued = JOBS.with(|tx| {
        tx.borrow().as_ref().is_some_and(|t| {
            t.try_send(Job {
                id,
                op,
                args,
                chosen,
            })
            .is_ok()
        })
    });
    if !queued {
        send(&response(
            id,
            Err("The desktop queue is busy. Try again.".into()),
        ));
    }
}

unsafe fn resize(hwnd: HWND) {
    if let Some(v) = view() {
        let mut rect = RECT::default();
        if GetClientRect(hwnd, &mut rect).is_ok() && rect.right > 0 && rect.bottom > 0 {
            let _ = v.SetBounds(rect);
        }
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        ROUTE => {
            let raw = INBOX.with(|q| q.borrow_mut().pop_front());
            if let Some(raw) = raw {
                route(hwnd, raw)
            }
        }
        PICK_TARGET => {
            let prompt =
                PROFILE_PICKER.with(|s| s.borrow().as_ref().and_then(|rx| rx.try_recv().ok()));
            if let Some(request) = prompt {
                let _ = request.send.send(choose_target(hwnd, &request));
            }
        }
        RETURN => {
            let reply = EVENTS.with(|rx| rx.borrow().as_ref().and_then(|r| r.try_recv().ok()));
            if let Some(data) = reply {
                send(&data);
            }
        }
        WM_SIZE => resize(hwnd),
        WM_MOVE => {
            if let Some(c) = view() {
                let _ = c.NotifyParentWindowPositionChanged();
            }
        }
        WM_SETFOCUS => {
            if let Some(c) = view() {
                let _ = c.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
        }
        WM_DPICHANGED => {
            let rect = &*(l.0 as *const RECT);
            let _ = SetWindowPos(
                hwnd,
                None,
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        WM_GETMINMAXINFO => {
            let limits = &mut *(l.0 as *mut MINMAXINFO);
            limits.ptMinTrackSize = POINT { x: 720, y: 480 };
        }
        WM_CLOSE => {
            if !CLOSING.with(|c| c.replace(true)) {
                if send(r#"{"event":"close"}"#) {
                    SetTimer(Some(hwnd), 1, 3000, None);
                } else {
                    ask_close(hwnd, false);
                }
            }
        }
        WM_TIMER if w.0 == 1 => ask_close(hwnd, false),
        WM_DESTROY => {
            let ctrl = VIEW.with(|c| c.take());
            if let Some(c) = ctrl {
                let _ = c.Close();
            }
            JOBS.with(|j| j.take());
            PostQuitMessage(0);
        }
        _ => return DefWindowProcW(hwnd, msg, w, l),
    }
    LRESULT(0)
}

pub fn run() -> Fallible<()> {
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let data = PathBuf::from(take_pwstr(SHGetKnownFolderPath(
            &FOLDERID_LocalAppData,
            KF_FLAG_DEFAULT,
            None,
        )?))
        .join("Impulse");
        fs::create_dir_all(&data)?;
        let instance = HINSTANCE(GetModuleHandleW(None)?.0);
        let class = w!("ImpulseCradleWindow");
        let icon = LoadIconW(Some(instance), PCWSTR(101usize as *const u16))?;
        let wc = WNDCLASSW {
            hInstance: instance,
            lpszClassName: class,
            lpfnWndProc: Some(window_proc),
            hIcon: icon,
            hCursor: LoadCursorW(None, IDC_ARROW)?,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(windows::core::Error::from_thread().into());
        }
        let width = GetSystemMetrics(SM_CXSCREEN).clamp(800, 1600);
        let height = GetSystemMetrics(SM_CYSCREEN).clamp(580, 1050);
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            w!("Impulse for Cradle"),
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            width - 70,
            height - 88,
            None,
            None,
            Some(instance),
            None,
        )?;
        worker(hwnd, &data);
        let ctrl = webview::start(hwnd, &data)?;
        VIEW.with(|c| c.replace(Some(ctrl)));
        resize(hwnd);
        let _ = ShowWindow(hwnd, SW_SHOW);
        let mut msg = MSG::default();
        loop {
            match GetMessageW(&mut msg, None, 0, 0).0 {
                -1 => return Err(windows::core::Error::from_thread().into()),
                0 => break,
                _ => {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
        CoUninitialize();
    }
    Ok(())
}

pub fn failure(why: &str) {
    let text=HSTRING::from(format!("Impulse could not open.\n\n{why}\n\nExtract the entire ZIP and check that Microsoft Edge WebView2 Runtime is installed. You can also open IDE.html in your browser."));
    unsafe {
        MessageBoxW(None, &text, w!("Impulse for Cradle"), MB_OK | MB_ICONERROR);
    }
}

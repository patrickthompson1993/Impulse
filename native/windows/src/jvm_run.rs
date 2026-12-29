// SPDX-License-Identifier: Apache-2.0
//! Process transport. The launcher takes already separated arguments, never
//! a shell string. On Windows a native Job confines descendants to this run.
use super::*;
use std::{
    io::{Read, Write},
    process::{Child, Stdio},
    time::{Duration, Instant},
};

#[cfg(windows)]
pub(super) mod tree {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::JobObjects::*,
    };
    pub(in crate::jvm) struct Tree(HANDLE);
    impl Tree {
        pub(in crate::jvm) fn attach(child: &Child) -> ResultOf<Self> {
            unsafe {
                let handle = Self(CreateJobObjectW(None, None).map_err(err)?);
                let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    handle.0,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )
                .map_err(err)?;
                AssignProcessToJobObject(handle.0, HANDLE(child.as_raw_handle())).map_err(err)?;
                Ok(handle)
            }
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}
#[cfg(not(windows))]
pub(super) mod tree {
    use super::*;
    pub(in crate::jvm) struct Tree;
    impl Tree {
        pub(in crate::jvm) fn attach(_: &Child) -> ResultOf<Self> {
            Ok(Tree)
        }
    }
}
fn read(mut pipe: impl Read + Send + 'static, tx: mpsc::SyncSender<(bool, Vec<u8>)>, debug: bool) {
    thread::spawn(move || {
        let mut bytes = [0; 8192];
        while let Ok(count) = pipe.read(&mut bytes) {
            if count == 0 || tx.send((debug, bytes[..count].to_vec())).is_err() {
                break;
            }
        }
    });
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Mode {
    Build,
    // A trusted JDK tool, with a time and private output budget.
    Tool(u64, usize),
    Interactive,
    Recording(u64),
    Debug,
}

/// Honor partial UTF-8 sequences at the boundary between pipe reads.
#[derive(Default)]
struct Stream {
    bytes: Vec<u8>,
    text: String,
    sent: usize,
}
impl Stream {
    fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        let mut i = 0;
        while i < self.bytes.len() {
            match std::str::from_utf8(&self.bytes[i..]) {
                Ok(t) => {
                    self.text.push_str(t);
                    i = self.bytes.len()
                }
                Err(e) => {
                    let next = i + e.valid_up_to();
                    self.text
                        .push_str(std::str::from_utf8(&self.bytes[i..next]).unwrap());
                    i = next;
                    if let Some(k) = e.error_len() {
                        self.text.push('\u{fffd}');
                        i += k
                    } else {
                        break;
                    }
                }
            }
        }
        self.bytes.drain(..i);
    }
    fn flush(&mut self, control: &Control) {
        const MAX: usize = 2 * 1024 * 1024;
        if self.text.is_empty() {
            return;
        }
        if self.sent < MAX {
            self.sent += self.text.len();
            control.log(&self.text);
            if self.sent >= MAX {
                control.log("\nConsole output reached 2 MB. Remaining text is hidden.\n")
            }
        }
        self.text.clear()
    }
}
impl Job {
    pub(super) fn run(&self, cmd: &mut Command, cwd: &Path, mode: Mode) -> ResultOf<i32> {
        self.execute(cmd, cwd, mode, None)
    }
    pub(super) fn execute(
        &self,
        cmd: &mut Command,
        cwd: &Path,
        mode: Mode,
        mut capture: Option<&mut Vec<u8>>,
    ) -> ResultOf<i32> {
        let control = &self.control;
        if control.cancelled() {
            return Ok(130);
        }
        let interactive = !matches!(mode, Mode::Build | Mode::Tool(..));
        cmd.current_dir(cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(if interactive {
                Stdio::piped()
            } else {
                Stdio::null()
            });
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Cannot start {}. {e}", cmd.get_program().to_string_lossy()))?;
        let guard = match tree::Tree::attach(&child) {
            Ok(tree) => tree,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Cannot supervise this JVM process. {e}"));
            }
        };
        let (send, readers) = mpsc::sync_channel(64);
        read(
            child.stdout.take().unwrap(),
            send.clone(),
            mode == Mode::Debug,
        );
        read(child.stderr.take().unwrap(), send, false);
        if let Some(mut stdin) = child.stdin.take() {
            let (tx, rx) = mpsc::sync_channel::<String>(16);
            thread::spawn(move || {
                while let Ok(msg) = rx.recv() {
                    if stdin
                        .write_all(msg.as_bytes())
                        .and_then(|_| stdin.flush())
                        .is_err()
                    {
                        break;
                    }
                }
            });
            let mut input = control.input.lock().unwrap();
            if mode == Mode::Debug {
                let mode = control.exception_mode.lock().unwrap();
                let initial = control.points.lock().unwrap().replacen(
                    "breakpoints2",
                    &format!("breakpoints2\t@{mode}"),
                    1,
                );
                let _ = tx.try_send(initial);
            }
            *input = Some(tx);
            drop(input);
            control.event(json!({"event":"ready"}));
        }
        let start = Instant::now();
        let mut limited = false;
        let mut guard = Some(guard);
        let mut stream = Stream::default();
        let mut pending = Vec::new();
        let mut flush = Instant::now();
        let mut exited = None;
        let mut disconnected = false;
        let mut failure = None;
        let mut detach_until = None;
        let tick = Duration::from_millis(18);
        loop {
            if exited.is_none() {
                if let Mode::Recording(seconds) = mode {
                    // Let JFR finish its duration and drain to disk first.
                    limited |= start.elapsed() >= Duration::from_secs(seconds + 2);
                }
                if let Mode::Tool(seconds, _) = mode {
                    if start.elapsed() >= Duration::from_secs(seconds) && failure.is_none() {
                        failure=Some("The JDK did not respond in time. Try a shorter recording or a smaller file.".to_owned());
                    }
                }
                if control.cancelled() || failure.is_some() || limited {
                    // Give the probe a chance to resume and detach. The externally
                    // launched target never belongs to our process group.
                    if control.attaching && detach_until.is_none() {
                        if let Some(input) = control.input.lock().unwrap().take() {
                            let _ = input.try_send("stop\n".to_owned());
                        }
                        detach_until = Some(Instant::now() + Duration::from_secs(1));
                    }
                    if detach_until.is_none_or(|t| Instant::now() >= t) {
                        drop(guard.take());
                        let _ = child.kill();
                    }
                }
                match child.try_wait() {
                    Ok(Some(status)) => {
                        drop(guard.take());
                        exited = Some((status.code().unwrap_or(1), Instant::now()));
                        control.input.lock().unwrap().take();
                    }
                    Err(e) => {
                        failure = Some(err(e));
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    }
                    Ok(None) => {}
                }
            }
            if let Some((_, when)) = exited {
                if disconnected || when.elapsed() > Duration::from_secs(1) {
                    break;
                }
            }
            if flush.elapsed() >= tick || stream.text.len() >= 32768 {
                stream.flush(control);
                flush = Instant::now();
            }
            if disconnected {
                thread::sleep(tick);
                continue;
            }
            match readers.recv_timeout(tick) {
                Ok((true, chunk)) => {
                    pending.extend(chunk);
                    let mut used = 0;
                    for line in pending.split_inclusive(|b| *b == b'\n') {
                        if !line.ends_with(b"\n") {
                            break;
                        }
                        used += line.len();
                        match serde_json::from_slice::<Value>(line) {
                            Ok(event) if event["event"] == "output" => {
                                if let Some(message) = event["text"].as_str() {
                                    stream.push(message.as_bytes())
                                }
                            }
                            Ok(event)
                                if matches!(
                                    event["event"].as_str(),
                                    Some(
                                        "paused"
                                            | "evaluated"
                                            | "cursorRejected"
                                            | "cursorRunning"
                                            | "attached"
                                    )
                                ) =>
                            {
                                stream.flush(control);
                                control.event(event)
                            }
                            _ => stream.push(line),
                        }
                    }
                    pending.drain(..used);
                    if pending.len() > 2 * 1024 * 1024 {
                        pending.clear();
                        failure = Some("Debugger response exceeded the 2 MB limit.".into())
                    }
                }
                Ok((false, chunk)) => {
                    if let Some(buf) = capture.as_deref_mut() {
                        if let Mode::Tool(_, limit) = mode {
                            if buf.len().saturating_add(chunk.len()) > limit {
                                failure =
                                    Some("The JDK reply exceeded the analysis budget.".to_owned());
                            } else {
                                buf.extend_from_slice(&chunk)
                            }
                        } else if buf.len() < 65536 {
                            buf.extend_from_slice(&chunk)
                        }
                    }
                    if !matches!(mode, Mode::Tool(..)) {
                        stream.push(&chunk)
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => disconnected = true,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
        control.input.lock().unwrap().take();
        stream.push(&pending);
        if !stream.bytes.is_empty() {
            stream.text.push('\u{fffd}')
        }
        stream.flush(control);
        if let Some(reason) = failure {
            return Err(reason);
        }
        Ok(if control.cancelled() {
            130
        } else if limited {
            super::profile::LIMIT_REACHED
        } else {
            exited.map_or(1, |s| s.0)
        })
    }
}
#[cfg(test)]
#[test]
fn split_utf8_and_invalid_input() {
    let mut s = Stream::default();
    let bytes = "Cradle → Ω".as_bytes();
    for &b in bytes {
        s.push(&[b])
    }
    s.push(&[0xfc, b'!']);
    assert_eq!(s.text, "Cradle → Ω�!");
}

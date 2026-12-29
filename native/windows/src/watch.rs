// SPDX-License-Identifier: Apache-2.0
//! Translate FILE_NOTIFY_INFORMATION batches into the same project change
//! events as the Mac host. No file is opened or read by the event decoder.
use super::workspace::{source, valid};
use std::collections::BTreeSet;

#[derive(Default, Debug, PartialEq)]
struct Changes {
    paths: BTreeSet<String>,
    rescan: bool,
}

impl Changes {
    fn all() -> Self {
        Self {
            rescan: true,
            ..Default::default()
        }
    }

    fn decode(mut batch: &[u8]) -> Self {
        let mut changes = Self::default();
        loop {
            if batch.len() < 12 {
                return Self::all();
            }
            let read = |i| u32::from_le_bytes(batch[i..i + 4].try_into().unwrap()) as usize;
            let (next, action, len) = (read(0), read(4), read(8));
            if len == 0 || len % 2 != 0 || len > batch.len() - 12 {
                return Self::all();
            }
            let wide: Vec<_> = batch[12..12 + len]
                .chunks_exact(2)
                .map(|s| u16::from_le_bytes([s[0], s[1]]))
                .collect();
            if let Ok(name) = String::from_utf16(&wide) {
                let path = name.replace('\\', "/");
                if valid(&path) {
                    if action != 3 {
                        // FILE_ACTION_MODIFIED
                        changes.rescan = true;
                    } else if source(&path) {
                        changes.paths.insert(path);
                    }
                }
            }
            if next == 0 {
                break;
            }
            if next < len + 12 || next > batch.len() || next % 4 != 0 {
                return Self::all();
            }
            batch = &batch[next..];
        }
        changes
    }
}

#[cfg(windows)]
pub use native::Watch;

#[cfg(windows)]
mod native {
    use super::Changes;
    use serde_json::json;
    use std::{
        fs::OpenOptions,
        io,
        os::windows::{
            fs::OpenOptionsExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        path::{Path, PathBuf},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        thread,
    };
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
            Storage::FileSystem::*,
            System::{
                Threading::{CreateEventW, WaitForSingleObject},
                IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
            },
        },
    };

    pub struct Watch(Arc<AtomicBool>);

    impl Watch {
        pub fn start(root: &Path, send: impl Fn(String) -> bool + Send + 'static) -> Self {
            let stop = Arc::new(AtomicBool::new(false));
            let flag = stop.clone();
            let base = root.to_path_buf();
            // Focus refresh and version-checked writes still work if watching is unavailable.
            thread::spawn(move || {
                let _ = listen(base, &flag, send);
            });
            Self(stop)
        }
    }

    impl Drop for Watch {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }

    fn listen(root: PathBuf, stop: &AtomicBool, send: impl Fn(String) -> bool) -> io::Result<()> {
        let dir = OpenOptions::new()
            .access_mode(FILE_LIST_DIRECTORY.0)
            .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0 | FILE_SHARE_DELETE.0)
            .custom_flags(
                FILE_FLAG_BACKUP_SEMANTICS.0
                    | FILE_FLAG_OVERLAPPED.0
                    | FILE_FLAG_OPEN_REPARSE_POINT.0,
            )
            .open(&root)?;
        let handle = HANDLE(dir.as_raw_handle());
        let event = unsafe { CreateEventW(None, true, false, PCWSTR::null())? };
        let _owner = unsafe { OwnedHandle::from_raw_handle(event.0) };
        let mask = FILE_NOTIFY_CHANGE_FILE_NAME
            | FILE_NOTIFY_CHANGE_DIR_NAME
            | FILE_NOTIFY_CHANGE_LAST_WRITE
            | FILE_NOTIFY_CHANGE_SIZE;
        let mut words = vec![0u32; 16 * 1024];
        while !stop.load(Ordering::Acquire) {
            let mut overlapped = OVERLAPPED {
                hEvent: event,
                ..Default::default()
            };
            let mut size = 0;
            // The buffer, event and OVERLAPPED must outlive every outstanding read,
            // including after cancellation. Always drain before returning.
            unsafe {
                ReadDirectoryChangesW(
                    handle,
                    words.as_mut_ptr().cast(),
                    (words.len() * 4) as u32,
                    true,
                    mask,
                    None,
                    Some(&mut overlapped),
                    None,
                )?;
                loop {
                    let state = WaitForSingleObject(event, 300);
                    if state == WAIT_OBJECT_0 {
                        break;
                    }
                    if state != WAIT_TIMEOUT || stop.load(Ordering::Acquire) {
                        let _ = CancelIoEx(handle, Some(&overlapped));
                        let _ = GetOverlappedResult(handle, &overlapped, &mut size, true);
                        return Ok(());
                    }
                }
                GetOverlappedResult(handle, &overlapped, &mut size, true)?;
            }
            if stop.load(Ordering::Acquire) || size as usize > words.len() * 4 {
                break;
            }
            let bytes =
                unsafe { std::slice::from_raw_parts(words.as_ptr().cast::<u8>(), size as usize) };
            let changes = Changes::decode(bytes);
            if !changes.rescan && changes.paths.is_empty() {
                continue;
            }
            let payload = json!({"event":"cradle-change", "detail":{"root":root,
                "changes":changes.paths, "rescan":changes.rescan}});
            if !send(payload.to_string()) {
                break;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(action: u32, path: &str, last: bool) -> Vec<u8> {
        let name: Vec<u8> = path.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let len = (12 + name.len() + 3) & !3;
        let next = if last { 0 } else { len as u32 };
        let mut data: Vec<_> = [next, action, name.len() as u32]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        data.extend(name);
        data.resize(len, 0);
        data
    }

    #[test]
    fn only_visible_changes() {
        let bytes = [
            record(3, "src\\écho.cradle", false),
            record(3, ".git\\secret.json", false),
            record(1, "build\\Test.java", false),
            record(3, "src\\écho.cradle", true),
        ]
        .concat();
        let changes = Changes::decode(&bytes);
        assert!(!changes.rescan);
        assert_eq!(
            changes.paths.into_iter().collect::<Vec<_>>(),
            ["src/écho.cradle"]
        );
        assert!(Changes::decode(&record(5, "src\\Renamed.kt", true)).rescan);
    }

    #[test]
    fn overflow_requests_rescan() {
        let mut partial = record(3, "src\\index.cradle", true);
        partial[0] = 4;
        for data in [&[][..], &partial, &partial[..14]] {
            assert_eq!(Changes::decode(data), Changes::all());
        }
    }
}

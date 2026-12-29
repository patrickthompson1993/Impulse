#![cfg_attr(windows, windows_subsystem = "windows")]
// SPDX-License-Identifier: Apache-2.0

#[cfg(windows)]
mod desktop;
#[cfg(any(windows, test))]
mod jvm;
#[cfg(any(windows, test))]
mod watch;
#[cfg(windows)]
mod webview;
#[cfg(any(windows, test))]
mod workspace;

#[cfg(windows)]
fn main() {
    if let Err(e) = desktop::run() {
        desktop::failure(&e.to_string());
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Build Impulse for a Windows target, or open dist/IDE.html in your browser.");
}

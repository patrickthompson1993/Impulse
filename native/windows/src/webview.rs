// SPDX-License-Identifier: Apache-2.0
//! Expose only the application embedded at link time. No HTTP server or
//! writable directory participates in the trusted origin.
use std::{path::Path, sync::mpsc};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::{
    core::{w, Interface, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{E_FAIL, HWND},
        UI::Shell::SHCreateMemStream,
    },
};

pub type Fallible<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const PAGE: &str = "https://impulse.invalid/index.html";
const APP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/desktop.html"));

fn trusted(url: &str) -> bool {
    url.split('#').next() == Some(PAGE)
}
unsafe fn text(
    get: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>,
) -> windows::core::Result<String> {
    let mut raw = PWSTR::null();
    get(&mut raw)?;
    Ok(take_pwstr(raw))
}

pub unsafe fn start(hwnd: HWND, data: &Path) -> Fallible<ICoreWebView2Controller> {
    let user = HSTRING::from(data.join("WebView").as_os_str());
    let (out, rx) = mpsc::channel();
    CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| {
            CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &user, None, &handler)
                .map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |hr, env| {
            hr?;
            let _ = out.send(env);
            Ok(())
        }),
    )?;
    let env = rx.recv()?.ok_or("The WebView2 Runtime is unavailable.")?;
    let driver = env.clone();
    let (out, rx) = mpsc::channel();
    CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| {
            driver
                .CreateCoreWebView2Controller(hwnd, &handler)
                .map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |hr, controller| {
            hr?;
            let _ = out.send(controller);
            Ok(())
        }),
    )?;
    let controller = rx
        .recv()?
        .ok_or("Windows could not create the editor surface.")?;
    if let Ok(c) = controller.cast::<ICoreWebView2Controller4>() {
        c.SetAllowExternalDrop(false)?;
    }
    if let Ok(c) = controller.cast::<ICoreWebView2Controller2>() {
        c.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR {
            A: 255,
            R: 16,
            G: 18,
            B: 22,
        })?;
    }
    let web = controller.CoreWebView2()?;
    let settings = web.Settings()?;
    settings.SetIsWebMessageEnabled(true)?;
    settings.SetIsStatusBarEnabled(false)?;
    settings.SetAreDefaultContextMenusEnabled(false)?;
    settings.SetAreDevToolsEnabled(false)?;
    settings.SetIsBuiltInErrorPageEnabled(false)?;
    settings.SetAreHostObjectsAllowed(false)?;
    settings.SetIsZoomControlEnabled(false)?;
    settings.SetAreDefaultScriptDialogsEnabled(false)?;
    if let Ok(s) = settings.cast::<ICoreWebView2Settings3>() {
        s.SetAreBrowserAcceleratorKeysEnabled(false)?;
    }
    if let Ok(s) = settings.cast::<ICoreWebView2Settings4>() {
        s.SetIsGeneralAutofillEnabled(false)?;
        s.SetIsPasswordAutosaveEnabled(false)?;
    }
    let mut token = 0;
    for filter in [w!("https://*"), w!("http://*")] {
        web.AddWebResourceRequestedFilter(filter, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
    }
    web.add_WebResourceRequested(&WebResourceRequestedEventHandler::create(Box::new(move|_,args|{
        if let Some(args)=args{
            let uri=text(|p|args.Request()?.Uri(p))?;
            let (bytes,code,reason)=if trusted(&uri){(APP,200,w!("OK"))}else{(&b"Offline"[..],403,w!("Forbidden"))};
            let stream=SHCreateMemStream(Some(bytes)).ok_or_else(||windows::core::Error::from(E_FAIL))?;
            let response=env.CreateWebResourceResponse(&stream,code,reason,
                w!("Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"))?;
            args.SetResponse(&response)?;
        }Ok(())
    })),&mut token)?;
    // The only permitted top-level navigation is the initial application.
    // In-page navigation and reload must not bypass the editor's dirty check.
    let started = std::cell::Cell::new(false);
    web.add_NavigationStarting(
        &NavigationStartingEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let uri = text(|p| args.Uri(p))?;
                args.SetCancel(!trusted(&uri) || started.replace(true))?;
            }
            Ok(())
        })),
        &mut token,
    )?;
    web.add_NewWindowRequested(
        &NewWindowRequestedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                args.SetHandled(true)?
            }
            Ok(())
        })),
        &mut token,
    )?;
    web.add_PermissionRequested(
        &PermissionRequestedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?
            }
            Ok(())
        })),
        &mut token,
    )?;
    web.add_WebMessageReceived(
        &WebMessageReceivedEventHandler::create(Box::new(move |sender, args| {
            if let (Some(web), Some(args)) = (sender, args) {
                if trusted(&text(|p| args.Source(p))?) && trusted(&text(|p| web.Source(p))?) {
                    let message = text(|p| args.WebMessageAsJson(p))?;
                    if message.len() <= 32 * 1024 * 1024 {
                        super::desktop::enqueue(hwnd, message)
                    }
                }
            }
            Ok(())
        })),
        &mut token,
    )?;
    web.Navigate(&HSTRING::from(PAGE))?;
    controller.SetIsVisible(true)?;
    Ok(controller)
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_embedded_application() {
        assert!(super::trusted("https://impulse.invalid/index.html#java"));
        for url in [
            "about:blank",
            "https://impulse.invalid/x",
            "file:///index.html",
            "https://impulse.invalid.evil/index.html",
            "https://impulse.invalid/index.html?x",
            "https://impulse.invalid/index.html/",
        ] {
            assert!(!super::trusted(url));
        }
    }
}

use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    for item in [
        "../../dist/IDE.html",
        "bridge.js",
        "Impulse.ico",
        "Impulse.rc",
        "Impulse.manifest",
    ] {
        println!("cargo:rerun-if-changed={item}");
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let shell = fs::read_to_string("../../dist/IDE.html")
        .expect("Build the browser workbench first with npm run build.");
    let bridge = fs::read_to_string("bridge.js").unwrap();
    assert!(
        shell.contains("</head>")
            && !bridge.contains("</script>")
            && shell.contains("Content-Security-Policy")
    );
    fs::write(
        out.join("desktop.html"),
        shell.replacen("</head>", &format!("<script>{bridge}</script></head>"), 1),
    )
    .unwrap();
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap();
    let msvc = env::var("CARGO_CFG_TARGET_ENV").unwrap() == "msvc";
    let obj = out.join(if msvc { "Impulse.res" } else { "Impulse.o" });
    let status = if msvc {
        println!("cargo:rustc-link-arg-bin=Impulse=/MANIFEST:NO");
        Command::new("rc.exe")
            .args(["/nologo", "/fo"])
            .arg(&obj)
            .arg("Impulse.rc")
            .status()
    } else {
        Command::new(format!("{arch}-w64-mingw32-windres"))
            .args(["-i", "Impulse.rc", "-O", "coff", "-o"])
            .arg(&obj)
            .status()
    }
    .expect("Install the matching Windows SDK (rc.exe) or LLVM-MinGW (windres).");
    assert!(status.success(), "Resource compilation failed");
    println!("cargo:rustc-link-arg-bin=Impulse={}", obj.display());
}

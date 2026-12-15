#[cfg(target_os = "windows")]
fn stage_com0com_payload() {
    // Runs on every Windows cargo build (dev/clippy/test), not only when bundling. Missing
    // driver files or a non-x86/x64 target only downgrade to a warning there: ordinary
    // development builds and cross-compilation must keep working, and the "artifact must be
    // complete" hard check is enforced by the release workflow's asset verification
    // (fail-closed there).
    //
    // This must run BEFORE `tauri_build::try_build`: tauri-build copies the `bundle.resources`
    // glob into the target directory, and on a fresh checkout the glob used to be resolved
    // before these files were staged, so development builds could silently miss the driver.
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let arch_dir = match arch.as_str() {
        "x86_64" => Some("x64"),
        "x86" => Some("x86"),
        other => {
            println!(
                "cargo:warning=com0com: unsupported target architecture '{other}', \
                 skipping driver copy (virtual port feature will be unavailable)"
            );
            None
        }
    };
    let Some(arch_dir) = arch_dir else {
        return;
    };

    let base = std::path::Path::new("../resources/com0com");
    let src_dir = base.join(arch_dir);
    let required_files = [
        "setupc.exe",
        "setup.dll",
        "com0com.sys",
        "com0com.inf",
        "com0com.cat",
        "cncport.inf",
        "comport.inf",
    ];

    let mut all_ok = true;
    for file in required_files {
        let src = src_dir.join(file);
        let dst = base.join(file);
        if src.exists() {
            if let Err(error) = std::fs::copy(&src, &dst) {
                println!("cargo:warning=com0com: failed to copy {arch_dir}/{file}: {error}");
                all_ok = false;
            }
        } else {
            println!("cargo:warning=com0com: {arch_dir}/{file} not found");
            all_ok = false;
        }
    }

    if !all_ok {
        println!(
            "cargo:warning=com0com: some driver files missing, virtual serial port feature may be unavailable"
        );
    }
}

fn main() {
    // Tauri validates resource paths during the Rust build, before
    // beforeBundleCommand generates the real dependency notice file.
    {
        let generated = std::path::Path::new("generated");
        std::fs::create_dir_all(generated).expect("failed to create generated resource directory");
        let notice = generated.join("THIRD_PARTY_DEPENDENCY_LICENSES.txt");
        if !notice.exists() {
            std::fs::write(&notice, b"TAUTERM_THIRD_PARTY_NOTICE_PLACEHOLDER\n")
                .expect("failed to create dependency notice placeholder");
        }
    }

    // Platform bundle configs declare the TRDP helper as a resource. The real
    // executable is built by scripts/prepare-service-bin.js in beforeBundleCommand,
    // which runs after the Rust build. Create a placeholder first so tauri-build
    // can validate bundle resources during the build-script phase.
    {
        std::fs::create_dir_all("binaries")
            .expect("failed to create src-tauri/binaries for TRDP helper");
        let target = std::env::var("TARGET").expect("TARGET is unavailable for TRDP sidecar");
        let target_os =
            std::env::var("CARGO_CFG_TARGET_OS").expect("CARGO_CFG_TARGET_OS is unavailable");
        let helper_name = if target_os == "windows" {
            format!("tauterm-trdp-bridge-{target}.exe")
        } else {
            format!("tauterm-trdp-bridge-{target}")
        };
        let binaries = std::path::Path::new("binaries");
        let placeholder = binaries.join(helper_name);
        let local_helper = binaries.join(if target_os == "windows" {
            "tauterm-trdp-bridge.exe"
        } else {
            "tauterm-trdp-bridge"
        });

        // `tauri dev` prepares the native helper in beforeDevCommand. Copy that
        // real executable into Tauri's target-triple sidecar slot so every desktop
        // development run exercises the complete TRDP-capable application. The
        // placeholder remains only as a validation fallback and runtime discovery
        // rejects it defensively. Release bundling replaces this path again in
        // beforeBundleCommand.
        if local_helper.is_file() {
            std::fs::copy(&local_helper, &placeholder)
                .expect("failed to stage TRDP bridge sidecar for development");
        } else if !placeholder.exists() {
            std::fs::write(&placeholder, b"TAUTERM_TRDP_PLACEHOLDER")
                .expect("failed to create TRDP bridge sidecar placeholder");
        }
    }

    // The service binary is produced by Cargo in the same build, while tauri-build
    // validates bundle.resources during the build-script phase. Create a placeholder
    // first; scripts/prepare-service-bin.js replaces it with the real binary before bundling.
    #[cfg(target_os = "windows")]
    {
        std::fs::create_dir_all("binaries")
            .expect("failed to create src-tauri/binaries for tauterm-service");
        let placeholder = std::path::Path::new("binaries").join("tauterm-service.exe");
        if !placeholder.exists() {
            std::fs::write(&placeholder, b"placeholder")
                .expect("failed to create tauterm-service.exe placeholder");
        }
        // The bounded setupc runner used by the NSIS hooks is a second Cargo binary; like the
        // service it gets a placeholder here so tauri-build validates the resource, then
        // prepare-service-bin.js replaces it with the real executable before bundling.
        let setupc_placeholder = std::path::Path::new("binaries").join("tauterm-setupc.exe");
        if !setupc_placeholder.exists() {
            std::fs::write(&setupc_placeholder, b"placeholder")
                .expect("failed to create tauterm-setupc.exe placeholder");
        }
    }

    #[cfg(target_os = "windows")]
    stage_com0com_payload();

    let target_os =
        std::env::var("CARGO_CFG_TARGET_OS").expect("CARGO_CFG_TARGET_OS is unavailable");
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    let tauri_attributes = if target_os == "windows" && target_env == "msvc" {
        tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest())
    } else {
        tauri_build::Attributes::new()
    };
    tauri_build::try_build(tauri_attributes).expect("failed to run tauri-build");

    if target_os == "windows" && target_env == "msvc" {
        // Tauri's dialog stack enables rfd/common-controls-v6. Cargo unit-test executables do
        // not inherit the application resource manifest generated by tauri-build, so a linked
        // TaskDialogIndirect import can otherwise fail before libtest starts with
        // STATUS_ENTRYPOINT_NOT_FOUND. Keep the manifest as a linker input for every MSVC
        // executable and let tauri-build generate the remaining icon/version resources without
        // a second manifest resource. This mirrors Tauri's own Windows test workaround.
        let manifest = std::path::Path::new("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        println!("cargo:rustc-link-arg=/WX");
    }
}

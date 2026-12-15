//! The single source of truth for "which platform am I running on and what can it do".
//!
//! The support floors live in `platform-matrix.json` (also rendered into the public platform
//! document and checked by CI). This module turns them into a runtime profile the frontend reads
//! instead of sniffing `navigator.platform` / user agent strings.
//!
//! The profile is a *capability* statement about the platform, not a health check of the current
//! installation. Runtime readiness (driver installed, service reachable, …) belongs to the
//! diagnostics model.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

const MATRIX_JSON: &str = include_str!("../platform-matrix.json");
const MATRIX_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebViewInfo {
    /// `webview2`, `webkit2gtk-4.1` or `wkwebview`.
    pub kind: String,
    /// The detected runtime version, when it can be measured on this platform.
    pub version: Option<String>,
    /// `registry`, `dlopen`, `os` or `unavailable`.
    pub source: String,
    /// The minimum version declared in the support matrix.
    pub min_version: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityInfo {
    pub id: &'static str,
    /// Whether the platform supports the capability at all. Runtime preconditions (a driver, a
    /// plugin binary, a user account) are reported by diagnostics, not here.
    pub available: bool,
    /// What the capability still needs at runtime, if anything.
    pub requires: &'static str,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlatformProfile {
    pub os: String,
    pub arch: String,
    pub os_version: Option<String>,
    pub os_supported: bool,
    pub os_support_note: Option<String>,
    pub webview: WebViewInfo,
    /// `Some(true)` passed the declared floor, `Some(false)` below it, `None` could not be measured.
    pub webview_supported: Option<bool>,
    pub webview_support_note: Option<String>,
    pub matrix_id: String,
    pub matrix_label: String,
    pub capabilities: Vec<CapabilityInfo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VersionFloor {
    kind: String,
    version: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixPlatform {
    id: String,
    os: String,
    arch: String,
    label: String,
    min_os: VersionFloor,
    min_webview: VersionFloor,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Matrix {
    schema_version: u32,
    platforms: Vec<MatrixPlatform>,
}

fn matrix() -> &'static Matrix {
    static MATRIX: OnceLock<Matrix> = OnceLock::new();
    MATRIX.get_or_init(|| {
        let matrix: Matrix =
            serde_json::from_str(MATRIX_JSON).expect("platform-matrix.json must be valid");
        assert_eq!(
            matrix.schema_version, MATRIX_SCHEMA_VERSION,
            "platform-matrix.json schema version must match the reader"
        );
        matrix
    })
}

fn os_name() -> &'static str {
    std::env::consts::OS
}

fn matrix_entry() -> Option<&'static MatrixPlatform> {
    let os = os_name();
    let arch = std::env::consts::ARCH;
    matrix()
        .platforms
        .iter()
        .find(|entry| entry.os == os && entry.arch == arch)
}

/// Decide whether the OS itself is supported. An unmeasurable version on a platform/architecture
/// that is in the matrix is recorded as unknown and does not turn startup fatal; only a measured
/// version below the floor (or a combination absent from the matrix) is unsupported.
fn os_supported_by_floor(in_matrix: bool, measured: Option<bool>) -> bool {
    in_matrix && measured != Some(false)
}

/// Compare dotted numeric versions (`131.0.2903.86` vs `131.0.2903.86`). Missing components are
/// zero, so `12` and `12.0` are equal.
fn version_at_least(actual: &str, minimum: &str) -> bool {
    fn parts(value: &str) -> Vec<u64> {
        value
            .trim()
            .split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect()
    }
    let actual = parts(actual);
    let minimum = parts(minimum);
    for index in 0..actual.len().max(minimum.len()) {
        let left = *actual.get(index).unwrap_or(&0);
        let right = *minimum.get(index).unwrap_or(&0);
        if left != right {
            return left > right;
        }
    }
    true
}

#[cfg(windows)]
fn read_windows_registry_string(subkey: &str, value: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
    };

    fn query(
        root: windows_sys::Win32::System::Registry::HKEY,
        subkey: &str,
        value: &str,
        is_dword: bool,
    ) -> Option<String> {
        let subkey: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
        let value: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        if is_dword {
            let mut data: u32 = 0;
            let mut size = std::mem::size_of::<u32>() as u32;
            let status = unsafe {
                RegGetValueW(
                    root,
                    subkey.as_ptr(),
                    value.as_ptr(),
                    RRF_RT_REG_DWORD,
                    std::ptr::null_mut(),
                    (&mut data as *mut u32).cast(),
                    &mut size,
                )
            };
            return (status == 0).then(|| data.to_string());
        }
        let mut size: u32 = 0;
        let status = unsafe {
            RegGetValueW(
                root,
                subkey.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if status != 0 || size == 0 {
            return None;
        }
        let mut buffer = vec![0u16; (size as usize / 2).max(1)];
        let status = unsafe {
            RegGetValueW(
                root,
                subkey.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buffer.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if status != 0 {
            return None;
        }
        let length = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..length]))
    }

    query(HKEY_LOCAL_MACHINE, subkey, value, false)
        .or_else(|| query(HKEY_CURRENT_USER, subkey, value, false))
}

#[cfg(windows)]
fn webview2_version() -> Option<String> {
    fn from_key(subkey: &str) -> Option<String> {
        use windows_sys::Win32::System::Registry::{
            RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
        };
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            let subkey_w: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
            let value_w: Vec<u16> = "pv".encode_utf16().chain(std::iter::once(0)).collect();
            let mut size: u32 = 0;
            let status = unsafe {
                RegGetValueW(
                    root,
                    subkey_w.as_ptr(),
                    value_w.as_ptr(),
                    RRF_RT_REG_SZ,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &mut size,
                )
            };
            if status != 0 || size == 0 {
                continue;
            }
            let mut buffer = vec![0u16; (size as usize / 2).max(1)];
            let status = unsafe {
                RegGetValueW(
                    root,
                    subkey_w.as_ptr(),
                    value_w.as_ptr(),
                    RRF_RT_REG_SZ,
                    std::ptr::null_mut(),
                    buffer.as_mut_ptr().cast(),
                    &mut size,
                )
            };
            if status == 0 {
                let length = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
                let version = String::from_utf16_lossy(&buffer[..length])
                    .trim()
                    .to_string();
                if !version.is_empty() {
                    return Some(version);
                }
            }
        }
        None
    }
    from_key(
        r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
    )
    .or_else(|| {
        from_key(r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}")
    })
}

#[cfg(target_os = "linux")]
fn linux_webkit_version() -> Option<String> {
    use std::ffi::{c_char, c_uint, c_void};

    unsafe {
        let name = b"libwebkit2gtk-4.1.so.0\0";
        let handle = libc::dlopen(
            name.as_ptr() as *const c_char,
            libc::RTLD_LAZY | libc::RTLD_NOLOAD,
        );
        let handle = if handle.is_null() {
            libc::dlopen(name.as_ptr() as *const c_char, libc::RTLD_LAZY)
        } else {
            handle
        };
        if handle.is_null() {
            return None;
        }
        let symbol = |name: &[u8]| -> Option<*const c_void> {
            let pointer = libc::dlsym(handle, name.as_ptr() as *const c_char);
            (!pointer.is_null()).then_some(pointer)
        };
        let major = symbol(b"webkit_get_major_version\0")?;
        let minor = symbol(b"webkit_get_minor_version\0")?;
        let micro = symbol(b"webkit_get_micro_version\0")?;
        let read = |pointer: *const c_void| -> c_uint {
            std::mem::transmute::<*const c_void, extern "C" fn() -> c_uint>(pointer)()
        };
        let version = format!("{}.{}.{}", read(major), read(minor), read(micro));
        libc::dlclose(handle);
        Some(version)
    }
}

#[cfg(target_os = "linux")]
fn linux_glibc_version() -> Option<String> {
    unsafe {
        let pointer = libc::gnu_get_libc_version();
        if pointer.is_null() {
            return None;
        }
        Some(
            std::ffi::CStr::from_ptr(pointer)
                .to_string_lossy()
                .into_owned(),
        )
    }
}

fn probe_os_version(floor: &VersionFloor) -> (Option<String>, Option<bool>, Option<String>) {
    match floor.kind.as_str() {
        "windows-build" => {
            let minimum_build = floor.version.parse::<u32>().unwrap_or(0);
            let build = read_windows_build_number();
            match build {
                Some(build) => {
                    let supported = build >= minimum_build;
                    let note = (!supported).then(|| {
                        format!(
                            "Windows build {build} is below the supported minimum build {minimum_build}."
                        )
                    });
                    (Some(format!("10.0.{build}")), Some(supported), note)
                }
                None => (
                    None,
                    None,
                    Some("Windows build number could not be read.".into()),
                ),
            }
        }
        "macos-version" => {
            let detected = macos_version();
            match detected {
                Some(version) => {
                    let supported = version_at_least(&version, &floor.version);
                    let note = (!supported).then(|| {
                        format!(
                            "macOS {version} is below the supported minimum {}.",
                            floor.version
                        )
                    });
                    (Some(version), Some(supported), note)
                }
                None => (
                    None,
                    None,
                    Some("macOS version could not be determined.".into()),
                ),
            }
        }
        "glibc" => {
            #[cfg(target_env = "gnu")]
            {
                match linux_glibc_version() {
                    Some(version) => {
                        let supported = version_at_least(&version, &floor.version);
                        let note = (!supported).then(|| {
                            format!(
                                "glibc {version} is below the supported minimum {}.",
                                floor.version
                            )
                        });
                        (Some(version), Some(supported), note)
                    }
                    None => (
                        None,
                        None,
                        Some("glibc version could not be determined.".into()),
                    ),
                }
            }
            #[cfg(not(target_env = "gnu"))]
            {
                // A non-glibc target is not an "unmeasured glibc" case: the declared Linux floor
                // is glibc-based, so this is a measured mismatch and must fail closed.
                (
                    None,
                    Some(false),
                    Some(format!(
                        "this target does not use glibc; the Linux support floor requires glibc {}.",
                        floor.version
                    )),
                )
            }
        }
        other => (
            None,
            None,
            Some(format!("Unknown version floor kind '{other}'.")),
        ),
    }
}

#[cfg(windows)]
fn read_windows_build_number() -> Option<u32> {
    read_windows_registry_string(
        r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
        "CurrentBuildNumber",
    )
    .and_then(|value| value.trim().parse::<u32>().ok())
}

#[cfg(not(windows))]
fn read_windows_build_number() -> Option<u32> {
    None
}

#[cfg(target_os = "macos")]
fn macos_version() -> Option<String> {
    let output = crate::kernel::process::hidden_command("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!version.is_empty()).then_some(version)
}

#[cfg(not(target_os = "macos"))]
fn macos_version() -> Option<String> {
    None
}

fn capabilities() -> Vec<CapabilityInfo> {
    let windows = cfg!(target_os = "windows");
    vec![
        CapabilityInfo {
            id: "virtual_serial",
            available: true,
            requires: if windows {
                "com0com 驱动与 TauTermService（或提升后的 helper）"
            } else {
                "无外部依赖（进程内 POSIX PTY 桥）"
            },
        },
        CapabilityInfo {
            id: "elevated_shell",
            available: windows,
            requires: "Windows：UAC 提权子终端",
        },
        CapabilityInfo {
            id: "updater",
            available: true,
            requires: if windows {
                "NSIS 安装身份（perMachine）"
            } else if cfg!(target_os = "macos") {
                "真实 .app 容器（DMG 只读运行时不可更新）"
            } else {
                "AppImage / deb / rpm 安装身份"
            },
        },
        CapabilityInfo {
            id: "trdp_capture",
            available: true,
            requires: "Npcap（Windows，用户自备）或系统 libpcap",
        },
    ]
}

impl PlatformProfile {
    pub fn build() -> Self {
        let os = os_name().to_string();
        let arch = std::env::consts::ARCH.to_string();
        let entry = matrix_entry();
        let fallback_floor = VersionFloor {
            kind: "unknown".into(),
            version: "0".into(),
        };
        let (os_version, os_supported, os_note) =
            probe_os_version(entry.map(|entry| &entry.min_os).unwrap_or(&fallback_floor));

        let (webview_kind, webview_version, webview_source) = {
            #[cfg(windows)]
            {
                let version = webview2_version();
                (
                    "webview2".to_string(),
                    version.clone(),
                    if version.is_some() {
                        "registry"
                    } else {
                        "unavailable"
                    }
                    .to_string(),
                )
            }
            #[cfg(target_os = "linux")]
            {
                let version = linux_webkit_version();
                (
                    "webkit2gtk-4.1".to_string(),
                    version.clone(),
                    if version.is_some() {
                        "dlopen"
                    } else {
                        "unavailable"
                    }
                    .to_string(),
                )
            }
            #[cfg(target_os = "macos")]
            {
                (
                    "wkwebview".to_string(),
                    os_version.clone(),
                    if os_version.is_some() {
                        "os"
                    } else {
                        "unavailable"
                    }
                    .to_string(),
                )
            }
            #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
            {
                ("unknown".to_string(), None, "unavailable".to_string())
            }
        };

        let min_webview = entry
            .map(|entry| entry.min_webview.version.clone())
            .unwrap_or_else(|| "0".into());
        let (webview_supported, webview_note) = match &webview_version {
            Some(version) => {
                let supported = version_at_least(version, &min_webview);
                (
                    Some(supported),
                    (!supported).then(|| {
                        format!("{webview_kind} {version} is below the supported minimum {min_webview}.")
                    }),
                )
            }
            None => (
                None,
                Some(format!("{webview_kind} version could not be measured.")),
            ),
        };

        let (matrix_id, matrix_label) = match entry {
            Some(entry) => (entry.id.clone(), entry.label.clone()),
            None => (format!("{os}-{arch}"), "Unsupported platform".to_string()),
        };

        Self {
            os,
            arch,
            os_version,
            os_supported: os_supported_by_floor(entry.is_some(), os_supported),
            os_support_note: if entry.is_none() {
                Some("This OS/architecture combination is not in the support matrix.".into())
            } else {
                os_note
            },
            webview: WebViewInfo {
                kind: webview_kind,
                version: webview_version,
                source: webview_source,
                min_version: min_webview,
            },
            webview_supported,
            webview_support_note: webview_note,
            matrix_id,
            matrix_label,
            capabilities: capabilities(),
        }
    }
}

/// Exposed to the frontend as the only platform/capability source.
#[tauri::command]
pub fn get_platform_profile() -> PlatformProfile {
    PlatformProfile::build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dotted_versions_compare_numerically() {
        assert!(version_at_least("131.0.2903.86", "131.0.2903.86"));
        assert!(version_at_least("131.0.2903.87", "131.0.2903.86"));
        assert!(version_at_least("132.0.0.0", "131.0.2903.86"));
        assert!(!version_at_least("130.9.9999.9999", "131.0.2903.86"));
        assert!(version_at_least("12", "12.0"));
        assert!(version_at_least("12.6.1", "12.0"));
        assert!(!version_at_least("11.7.10", "12.0"));
        assert!(version_at_least("2.36.0", "2.36"));
        assert!(!version_at_least("2.35.9", "2.36.0"));
    }

    #[test]
    fn an_unmeasurable_os_version_is_unknown_not_unsupported() {
        assert!(os_supported_by_floor(true, Some(true)));
        assert!(os_supported_by_floor(true, None));
        assert!(!os_supported_by_floor(true, Some(false)));
        assert!(!os_supported_by_floor(false, None));
        assert!(!os_supported_by_floor(false, Some(true)));
    }

    #[test]
    fn matrix_is_well_formed() {
        let matrix = matrix();
        assert_eq!(matrix.schema_version, MATRIX_SCHEMA_VERSION);
        assert!(matrix.platforms.len() >= 3);
        for entry in &matrix.platforms {
            assert!(!entry.id.is_empty());
            assert!(!entry.min_os.version.is_empty());
            assert!(!entry.min_webview.version.is_empty());
        }
        let mut ids: Vec<_> = matrix
            .platforms
            .iter()
            .map(|entry| entry.id.as_str())
            .collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(
            ids.len(),
            matrix.platforms.len(),
            "platform ids must be unique"
        );
    }

    #[test]
    fn profile_is_consistent_with_the_host_platform() {
        let profile = PlatformProfile::build();
        assert_eq!(profile.os, os_name());
        assert_eq!(profile.arch, std::env::consts::ARCH);
        // The host running the tests is a supported target.
        assert!(
            profile.os_supported,
            "os support: {:?}",
            profile.os_support_note
        );
        assert!(!profile.capabilities.is_empty());
        assert_eq!(
            profile
                .capabilities
                .iter()
                .find(|c| c.id == "virtual_serial")
                .map(|c| c.available),
            Some(true)
        );
    }
}

//! Machine-level Windows ownership state for virtual serial endpoints.
//!
//! Both TauTermService and the direct-UAC helper use the same protected store. The GUI may read
//! ownership records to hide internal bridge ports and report orphan counts, but it never writes
//! this directory. This keeps persisted ownership usable as privileged deletion evidence without
//! trusting user-writable AppData.

use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};

use windows_sys::core::PWSTR;
use windows_sys::Win32::Foundation::{GetLastError, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    GetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    SetFileSecurityW, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileAttributesW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, INVALID_FILE_ATTRIBUTES,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramData, SHGetKnownFolderPath};

/// File name of the endpoint-ownership ledger inside [`ownership_state_dir`].
///
/// Kept here (next to the directory it lives in) so the privileged entry points can validate the
/// file's provenance before the manager ever reads it.
pub const OWNERSHIP_STATE_FILE: &str = "com0com_state.json";
/// Exact identity of the temporary installer pair that must be reconciled after an interrupted
/// driver installation.
pub const PENDING_TEMPORARY_PAIR_FILE: &str = "temporary-driver-pair.json";
/// Active service log written beside the ownership state.
pub const SERVICE_LOG_FILE: &str = "tauterm-service.log";
/// Single rotated service-log file replaced at the next rotation.
pub const SERVICE_LOG_ROTATED_FILE: &str = "tauterm-service.log.1";

/// Every file name a privileged TauTerm component reads, follows, renames or writes inside the
/// protected state directory. The list is the single owner of that inventory: the directory
/// bootstrap validates and quarantines each entry before any service/helper uses the directory.
pub const PRIVILEGED_STATE_FILES: [&str; 4] = [
    OWNERSHIP_STATE_FILE,
    PENDING_TEMPORARY_PAIR_FILE,
    SERVICE_LOG_FILE,
    SERVICE_LOG_ROTATED_FILE,
];

/// Well-known SIDs that are allowed to own the ownership ledger.
///
/// Objects created by an elevated process default to the Administrators group as owner, so both
/// SYSTEM and BUILTIN\Administrators are legitimate. Any other owner means an unprivileged
/// principal created (and can therefore still rewrite) the file.
const LOCAL_SYSTEM_SID: &str = "S-1-5-18";
const BUILTIN_ADMINISTRATORS_SID: &str = "S-1-5-32-544";

fn program_data_dir() -> PathBuf {
    unsafe {
        let mut raw: PWSTR = std::ptr::null_mut();
        let result = SHGetKnownFolderPath(&FOLDERID_ProgramData, 0, std::ptr::null_mut(), &mut raw);
        if result == 0 && !raw.is_null() {
            let mut len = 0usize;
            while *raw.add(len) != 0 {
                len += 1;
            }
            let path = PathBuf::from(OsString::from_wide(std::slice::from_raw_parts(raw, len)));
            CoTaskMemFree(raw.cast());
            return path;
        }
        if !raw.is_null() {
            CoTaskMemFree(raw.cast());
        }
    }

    // Fail to a fixed machine path rather than a caller-controlled environment variable.
    PathBuf::from(r"C:\ProgramData")
}

fn machine_state_root() -> PathBuf {
    program_data_dir().join("TauTerm")
}

pub fn ownership_state_dir() -> PathBuf {
    machine_state_root().join("virtual-port")
}

/// Create/repair the ownership directory from a privileged process.
///
/// The machine-state root and ownership child are assigned to the built-in Administrators group
/// and receive a protected DACL: Authenticated Users get read access only, while SYSTEM and
/// Administrators retain full control. Files created inside inherit the same policy, so an
/// unprivileged process cannot forge endpoint ownership records or retain control by pre-creating
/// the parent directory.
pub fn ensure_ownership_state_dir() -> Result<PathBuf, String> {
    let root = machine_state_root();
    reject_reparse_point(&root)?;
    std::fs::create_dir_all(&root).map_err(|error| {
        format!(
            "failed to create TauTerm machine-state directory {}: {error}",
            root.display()
        )
    })?;
    validate_machine_path(&root)?;
    apply_protected_machine_acl(&root)?;

    let directory = ownership_state_dir();
    reject_reparse_point(&directory)?;
    std::fs::create_dir_all(&directory).map_err(|error| {
        format!(
            "failed to create virtual-port ownership directory {}: {error}",
            directory.display()
        )
    })?;
    validate_machine_path(&directory)?;
    apply_protected_machine_acl(&directory)?;

    // The directory ACL only governs objects created after it was applied. A state file planted
    // before the first privileged run keeps its original owner (and therefore keeps implicit
    // WRITE_DAC/READ_CONTROL for that owner), so every state file must be validated and
    // quarantined before the service or helper reads, renames or opens it for append.
    let discarded = quarantine_untrusted_state_files(&directory)?;
    if discarded > 0 {
        log::warn!(
            "discarded {discarded} untrusted virtual-port state file(s) from {:?}",
            directory
        );
    }
    Ok(directory)
}

/// Remove any known state file that a privileged process cannot vouch for.
///
/// Returns the number of discarded files. Only privileged callers reach this (it requires
/// deleting files inside a protected directory).
pub fn quarantine_untrusted_state_files(directory: &Path) -> Result<usize, String> {
    let mut discarded = 0usize;
    for name in PRIVILEGED_STATE_FILES {
        let path = directory.join(name);
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(format!(
                    "failed to inspect virtual-port state {}: {error}",
                    path.display()
                ))
            }
        };

        if let Err(reason) = verify_privileged_state_file(&path) {
            // `remove_file` unlinks a symlink itself instead of its target; a junction or
            // directory occupying a state path is removed with `remove_dir`, which never recurses.
            let removed = if metadata.is_dir() {
                std::fs::remove_dir(&path)
            } else {
                std::fs::remove_file(&path)
            };
            removed.map_err(|error| {
                format!(
                    "failed to discard untrusted virtual-port state {}: {error}",
                    path.display()
                )
            })?;
            log::warn!(
                "discarded untrusted virtual-port state {:?}: {reason}",
                path
            );
            discarded += 1;
        }
    }
    Ok(discarded)
}

/// Verify that a privileged state file was created by a privileged principal and is a regular,
/// non-redirected file with no alias.
///
/// Every reader (privileged or not) must call this before trusting any record: a record that was
/// never written by TauTerm must not authorize deleting a driver bus.
pub fn verify_privileged_state_file(path: &Path) -> Result<(), String> {
    let attributes = file_attributes(path)
        .ok_or_else(|| format!("failed to read attributes of {}", path.display()))?;
    let is_reparse_point = attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    let is_directory = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    let owner = file_owner_sid(path)?;
    let hard_link_count = hard_link_count(path);
    match state_file_provenance_error(&owner, is_reparse_point, is_directory, hard_link_count) {
        Some(reason) => Err(format!("{}: {reason}", path.display())),
        None => Ok(()),
    }
}

fn is_privileged_owner_sid(sid: &str) -> bool {
    sid == LOCAL_SYSTEM_SID || sid == BUILTIN_ADMINISTRATORS_SID
}

/// Decide whether an observed state-file owner/reparse/link state may be trusted.
///
/// Pure so the rejection rules are unit-tested without depending on the test process's
/// elevation level.
fn state_file_provenance_error(
    owner_sid: &str,
    is_reparse_point: bool,
    is_directory: bool,
    hard_link_count: Option<u32>,
) -> Option<String> {
    if is_reparse_point {
        return Some("is a reparse point, not a regular ownership file".into());
    }
    if is_directory {
        return Some("is a directory, not a regular ownership file".into());
    }
    if let Some(count) = hard_link_count {
        if count != 1 {
            return Some(format!(
                "has {count} hard links, so it may be an alias of another file"
            ));
        }
    }
    if !is_privileged_owner_sid(owner_sid) {
        return Some(format!(
            "owned by {owner_sid}, which is not SYSTEM or Administrators"
        ));
    }
    None
}

fn file_attributes(path: &Path) -> Option<u32> {
    let wide_path = wide(&path.to_string_lossy());
    let attributes = unsafe { GetFileAttributesW(wide_path.as_ptr()) };
    (attributes != INVALID_FILE_ATTRIBUTES).then_some(attributes)
}

fn hard_link_count(path: &Path) -> Option<u32> {
    let file = std::fs::File::open(path).ok()?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) };
    (ok != 0).then_some(info.nNumberOfLinks)
}

fn file_owner_sid(path: &Path) -> Result<String, String> {
    let wide_path = wide(&path.to_string_lossy());
    let mut owner: PSID = std::ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let status = unsafe {
        GetNamedSecurityInfoW(
            wide_path.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 || owner.is_null() {
        if !descriptor.is_null() {
            unsafe {
                let _ = LocalFree(descriptor);
            }
        }
        return Err(format!(
            "failed to read the owner of {} (Win32 {status})",
            path.display()
        ));
    }

    let mut raw_sid: PWSTR = std::ptr::null_mut();
    let converted = unsafe { ConvertSidToStringSidW(owner, &mut raw_sid) };
    let owner_string = if converted != 0 && !raw_sid.is_null() {
        let mut len = 0usize;
        while unsafe { *raw_sid.add(len) } != 0 {
            len += 1;
        }
        Some(unsafe {
            OsString::from_wide(std::slice::from_raw_parts(raw_sid as *const u16, len))
                .to_string_lossy()
                .into_owned()
        })
    } else {
        None
    };
    unsafe {
        if !raw_sid.is_null() {
            let _ = LocalFree(raw_sid as *mut core::ffi::c_void);
        }
        let _ = LocalFree(descriptor);
    }
    owner_string.ok_or_else(|| format!("failed to format the owner SID of {}", path.display()))
}

/// Refuse a directory that is a reparse point before creating anything beneath it.
///
/// `create_dir_all` succeeds on an existing junction, which would let a pre-created link redirect
/// the protected ledger to an attacker-controlled location.
fn reject_reparse_point(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => {
            let attributes = file_attributes(path)
                .ok_or_else(|| format!("failed to read attributes of {}", path.display()))?;
            if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(format!(
                    "{} is a reparse point; refusing to use it for machine state",
                    path.display()
                ));
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("failed to inspect {}: {error}", path.display())),
    }
}

fn validate_machine_path(path: &Path) -> Result<(), String> {
    let program_data = program_data_dir();
    let canonical_root = program_data
        .canonicalize()
        .map_err(|error| format!("failed to canonicalize ProgramData: {error}"))?;
    let canonical_path = path.canonicalize().map_err(|error| {
        format!(
            "failed to canonicalize virtual-port ownership directory {}: {error}",
            path.display()
        )
    })?;
    if !canonical_path.starts_with(&canonical_root) {
        return Err(format!(
            "virtual-port ownership directory escaped ProgramData: {}",
            canonical_path.display()
        ));
    }
    Ok(())
}

fn apply_protected_machine_acl(path: &Path) -> Result<(), String> {
    // O:BA prevents a pre-created user-owned directory from retaining implicit owner control.
    // D:P protects the DACL from parent inheritance. AU gets read-only access; SYSTEM and the
    // built-in Administrators group retain full control. OI/CI propagate to state files.
    let sddl = wide("O:BAD:P(A;OICI;GR;;;AU)(A;OICI;GA;;;SY)(A;OICI;GA;;;BA)");
    let mut descriptor: *mut core::ffi::c_void = std::ptr::null_mut();
    let mut descriptor_size = 0u32;
    let converted = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            &mut descriptor_size,
        )
    };
    if converted == 0 || descriptor.is_null() {
        return Err(format!(
            "failed to build virtual-port ownership DACL (Win32 {})",
            unsafe { GetLastError() }
        ));
    }

    let path = wide(&path.to_string_lossy());
    let applied = unsafe {
        SetFileSecurityW(
            path.as_ptr(),
            OWNER_SECURITY_INFORMATION
                | DACL_SECURITY_INFORMATION
                | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        )
    };
    let apply_error = (applied == 0).then(|| unsafe { GetLastError() });
    unsafe {
        let _ = LocalFree(descriptor);
    }
    if let Some(error) = apply_error {
        return Err(format!(
            "failed to protect virtual-port ownership directory (Win32 {error})"
        ));
    }
    Ok(())
}

fn wide(value: &str) -> Vec<u16> {
    std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ownership_path_is_machine_level() {
        let path = ownership_state_dir();
        assert!(path.ends_with(Path::new("TauTerm").join("virtual-port")));
        assert!(!path
            .to_string_lossy()
            .to_ascii_lowercase()
            .contains("appdata"));
    }

    #[test]
    fn only_system_and_administrators_may_own_the_ledger() {
        assert!(is_privileged_owner_sid("S-1-5-18"));
        assert!(is_privileged_owner_sid("S-1-5-32-544"));
        assert!(!is_privileged_owner_sid("S-1-5-21-1-2-3-1001"));
        assert!(!is_privileged_owner_sid("S-1-5-32-545"));
        assert!(!is_privileged_owner_sid(""));
    }

    #[test]
    fn user_owned_or_redirected_ledgers_are_rejected() {
        assert!(state_file_provenance_error("S-1-5-18", false, false, Some(1)).is_none());
        assert!(state_file_provenance_error("S-1-5-32-544", false, false, Some(1)).is_none());
        // The forged-ledger case: a standard user created the file before the first privileged run.
        assert!(
            state_file_provenance_error("S-1-5-21-1-2-3-1001", false, false, Some(1))
                .unwrap()
                .contains("not SYSTEM or Administrators")
        );
        // A junction/symlink would redirect the protected ledger to attacker-controlled content.
        assert!(
            state_file_provenance_error("S-1-5-32-544", true, false, Some(1))
                .unwrap()
                .contains("reparse point")
        );
        // A directory at the ledger path is not a regular ownership file even when its owner
        // looks privileged; quarantine must remove it instead of letting every read fail.
        assert!(
            state_file_provenance_error("S-1-5-32-544", false, true, Some(1))
                .unwrap()
                .contains("directory")
        );
        // An alias can let another owner rewrite a file that otherwise looks privileged.
        assert!(
            state_file_provenance_error("S-1-5-32-544", false, false, Some(2))
                .unwrap()
                .contains("hard links")
        );
        assert!(state_file_provenance_error("S-1-5-18", false, false, None).is_none());
    }
}

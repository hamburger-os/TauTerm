//! Serializes com0com mutations across the installer, service and elevated helper.

use std::os::windows::ffi::OsStrExt;
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, HANDLE};
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};

const WAIT_OBJECT_0: u32 = 0;
const WAIT_ABANDONED: u32 = 0x0000_0080;
const WAIT_TIMEOUT: u32 = 258;
const MUTATION_LOCK_TIMEOUT_MS: u32 = 120_000;
// The Windows installer reads these constants when compiling its mutex guard.
const MUTATION_LOCK_NAME: &str = r"Global\TauTermCom0comMutation";
const MUTATION_LOCK_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";

fn wide(value: &str) -> Vec<u16> {
    std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub(super) struct DriverMutationGuard {
    handle: HANDLE,
}

impl DriverMutationGuard {
    pub(super) fn acquire() -> Result<Self, String> {
        let name = wide(MUTATION_LOCK_NAME);
        let sddl = wide(MUTATION_LOCK_SDDL);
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
                "failed to build com0com mutation mutex DACL (Win32 {})",
                unsafe { GetLastError() }
            ));
        }

        let security = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let handle = unsafe { CreateMutexW(&security, 0, name.as_ptr()) };
        let create_error = handle.is_null().then(|| unsafe { GetLastError() });
        unsafe {
            let _ = LocalFree(descriptor);
        }
        if let Some(error) = create_error {
            return Err(format!(
                "failed to create/open com0com mutation mutex (Win32 {error})"
            ));
        }
        let wait = unsafe { WaitForSingleObject(handle, MUTATION_LOCK_TIMEOUT_MS) };
        if wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED {
            unsafe { CloseHandle(handle) };
            if wait == WAIT_TIMEOUT {
                return Err("timed out waiting for com0com mutation lock".into());
            }
            return Err(format!("failed waiting for com0com mutation lock ({wait})"));
        }
        Ok(Self { handle })
    }
}

impl Drop for DriverMutationGuard {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.handle);
            CloseHandle(self.handle);
        }
    }
}

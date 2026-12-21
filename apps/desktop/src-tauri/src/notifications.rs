use std::{collections::VecDeque, path::Path};

#[cfg(target_os = "windows")]
use std::{ffi::OsStr, os::windows::ffi::OsStrExt, ptr::null_mut};

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
        RegCreateKeyExW, RegSetValueExW,
    },
    UI::Shell::SetCurrentProcessExplicitAppUserModelID,
};

const MAX_NOTIFICATION_TARGETS: usize = 32;

#[cfg(target_os = "windows")]
const AUMID: &str = "io.github.nbsp1221.beluga";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotificationTarget {
    pub host_id: String,
    pub session_id: String,
}

#[derive(Default)]
pub struct NotificationTargets {
    entries: VecDeque<(i32, NotificationTarget)>,
}

impl NotificationTargets {
    pub fn insert(&mut self, id: i32, target: NotificationTarget) {
        self.entries.retain(|(existing_id, _)| *existing_id != id);
        if self.entries.len() >= MAX_NOTIFICATION_TARGETS {
            self.entries.pop_front();
        }
        self.entries.push_back((id, target));
    }

    pub fn take(&mut self, id: i32) -> Option<NotificationTarget> {
        let index = self
            .entries
            .iter()
            .position(|(existing_id, _)| *existing_id == id)?;
        self.entries.remove(index).map(|(_, target)| target)
    }
}

#[cfg(target_os = "windows")]
fn wide_null(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
unsafe fn set_reg_sz(key: HKEY, name: &str, value: &OsStr) {
    let name_w = wide_null(OsStr::new(name));
    let value_w = wide_null(value);
    let byte_len = (value_w.len() * std::mem::size_of::<u16>()) as u32;
    unsafe {
        let _ = RegSetValueExW(
            key,
            name_w.as_ptr(),
            0,
            REG_SZ,
            value_w.as_ptr().cast::<u8>(),
            byte_len,
        );
    }
}

/// Bind the running process to Beluga's AppUserModelID and ensure HKCU metadata exists
/// so native Windows toasts render cleanly in both NSIS-installed and portable `.exe` builds.
#[cfg(target_os = "windows")]
pub fn register_windows_aumid(icon_path: Option<&Path>) {
    let aumid_w = wide_null(OsStr::new(AUMID));
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(aumid_w.as_ptr());
    }

    let subkey = format!("Software\\Classes\\AppUserModelId\\{AUMID}");
    let subkey_w = wide_null(OsStr::new(&subkey));
    let mut key: HKEY = null_mut();
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            0,
            null_mut(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            null_mut(),
            &mut key,
            null_mut(),
        )
    };
    if status == 0 && !key.is_null() {
        unsafe {
            set_reg_sz(key, "DisplayName", OsStr::new("Beluga"));
            if let Some(icon) = icon_path.filter(|path| path.exists()) {
                set_reg_sz(key, "IconUri", icon.as_os_str());
            }
            let _ = RegCloseKey(key);
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn register_windows_aumid(_icon_path: Option<&Path>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_targets_evict_oldest_and_take_by_id() {
        let mut targets = NotificationTargets::default();
        for id in 1..=35 {
            targets.insert(
                id,
                NotificationTarget {
                    host_id: "local".into(),
                    session_id: format!("s-{id}"),
                },
            );
        }
        assert_eq!(targets.take(1), None);
        assert_eq!(targets.take(3), None);
        assert_eq!(
            targets.take(4),
            Some(NotificationTarget {
                host_id: "local".into(),
                session_id: "s-4".into(),
            })
        );
        assert_eq!(targets.take(4), None);
    }
}

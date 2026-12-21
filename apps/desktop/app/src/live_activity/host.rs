//! Abstraction over the Swift ActivityKit bridge so lifecycle logic can be
//! tested without WidgetKit or macOS 27.3.

use std::sync::Arc;

/// Availability codes returned by the Swift bridge.
pub const AVAILABILITY_OS_UNSUPPORTED: i32 = -1;
pub const AVAILABILITY_EXTENSION_MISSING: i32 = 0;
pub const AVAILABILITY_SYSTEM_DISABLED: i32 = 1;
pub const AVAILABILITY_READY: i32 = 2;

pub trait ActivityHost: Send + Sync {
    /// -1: macOS < 27.3 (or not macOS); 0: OS supports it but the appex is not
    /// embedded (for example `tauri dev`); 1: extension present but the user
    /// disabled Live Activities for the app; 2: ready.
    fn availability(&self) -> i32;
    fn active_count(&self) -> i32;
    fn app_active(&self) -> bool;
    fn sync(&self, state_json: &str, stale_seconds: f64) -> i32;
    fn end(&self, state_json: Option<&str>, dismissal_seconds: f64) -> i32;
}

pub fn default_host() -> Arc<dyn ActivityHost> {
    #[cfg(all(target_os = "macos", live_activity_bridge))]
    {
        Arc::new(SystemHost)
    }
    #[cfg(not(all(target_os = "macos", live_activity_bridge)))]
    {
        Arc::new(UnsupportedHost)
    }
}

#[cfg(not(all(target_os = "macos", live_activity_bridge)))]
struct UnsupportedHost;

#[cfg(not(all(target_os = "macos", live_activity_bridge)))]
impl ActivityHost for UnsupportedHost {
    fn availability(&self) -> i32 {
        AVAILABILITY_OS_UNSUPPORTED
    }
    fn active_count(&self) -> i32 {
        0
    }
    fn app_active(&self) -> bool {
        true
    }
    fn sync(&self, _state_json: &str, _stale_seconds: f64) -> i32 {
        -1
    }
    fn end(&self, _state_json: Option<&str>, _dismissal_seconds: f64) -> i32 {
        -1
    }
}

#[cfg(all(target_os = "macos", live_activity_bridge))]
mod ffi {
    use std::os::raw::{c_char, c_double, c_int};

    extern "C" {
        pub fn mix_la_availability() -> c_int;
        pub fn mix_la_active_count() -> c_int;
        pub fn mix_la_app_active() -> c_int;
        pub fn mix_la_sync(state_json: *const c_char, stale_seconds: c_double) -> c_int;
        pub fn mix_la_end(state_json: *const c_char, dismissal_seconds: c_double) -> c_int;
    }
}

#[cfg(all(target_os = "macos", live_activity_bridge))]
struct SystemHost;

#[cfg(all(target_os = "macos", live_activity_bridge))]
impl ActivityHost for SystemHost {
    fn availability(&self) -> i32 {
        // SAFETY: the Swift bridge is statically linked; this function only
        // reads OS/framework availability.
        unsafe { ffi::mix_la_availability() }
    }

    fn active_count(&self) -> i32 {
        unsafe { ffi::mix_la_active_count() }
    }

    fn app_active(&self) -> bool {
        unsafe { ffi::mix_la_app_active() != 0 }
    }

    fn sync(&self, state_json: &str, stale_seconds: f64) -> i32 {
        let Ok(raw) = std::ffi::CString::new(state_json) else {
            return -1;
        };
        unsafe { ffi::mix_la_sync(raw.as_ptr(), stale_seconds) }
    }

    fn end(&self, state_json: Option<&str>, dismissal_seconds: f64) -> i32 {
        match state_json {
            Some(json) => match std::ffi::CString::new(json) {
                Ok(raw) => unsafe { ffi::mix_la_end(raw.as_ptr(), dismissal_seconds) },
                Err(_) => unsafe { ffi::mix_la_end(std::ptr::null(), dismissal_seconds) },
            },
            None => unsafe { ffi::mix_la_end(std::ptr::null(), dismissal_seconds) },
        }
    }
}

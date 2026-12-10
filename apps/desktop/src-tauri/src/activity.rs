//! Zero-pixel desktop activity sensor, pre-OCR window blocklist, and OS vault key management.
//!
//! Tier 0 tracks idle/focus categories (`< 0.5%` CPU, zero pixels recorded) to compute Cost of Interruption (`COI`).
//! Tier 1 window context capture runs strictly on explicit user request and refuses sensitive password/banking/private windows.

use serde::{Deserialize, Serialize};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};
#[cfg(not(windows))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static ENTROPY_COUNTER: AtomicU64 = AtomicU64::new(1);

const BLOCKED_APP_TOKENS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "dashlane",
    "lastpass",
    "proton pass",
    "keychain access",
    "seahorse",
    "gnome-keyring",
    "kwallet",
    "gpg-agent",
    "pinentry",
];

const BLOCKED_TITLE_TOKENS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "private browsing",
    "incognito",
    "inprivate",
    "tor browser",
    "online banking",
    "netbanking",
    "two-factor",
    "recovery phrase",
    "seed phrase",
    "master password",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySnapshot {
    pub idle_seconds: u64,
    pub is_fullscreen: bool,
    pub in_call_or_dnd: bool,
    pub app_category: String,
    pub coi: f64,
    pub blocked_for_capture: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowContextCapture {
    pub ok: bool,
    pub blocked: bool,
    pub reason: Option<String>,
    pub app_name: String,
    pub window_title: String,
    pub category: String,
}

/// Mandatory pre-OCR / pre-capture blocklist check for credential managers, private browsing, and banking windows.
pub fn is_blocked_window(app_name: &str, window_title: &str) -> bool {
    let app_lower = app_name.trim().to_ascii_lowercase();
    let title_lower = window_title.trim().to_ascii_lowercase();
    if BLOCKED_APP_TOKENS.iter().any(|tok| app_lower.contains(tok)) {
        return true;
    }
    if BLOCKED_TITLE_TOKENS.iter().any(|tok| title_lower.contains(tok)) {
        return true;
    }
    false
}

/// Classifies the focused application into a coarse privacy-preserving activity bucket (zero window text stored).
pub fn classify_app_category(app_name: &str, window_title: &str) -> &'static str {
    if is_blocked_window(app_name, window_title) {
        return "blocked";
    }
    let combined = format!("{} {}", app_name.to_ascii_lowercase(), window_title.to_ascii_lowercase());
    if ["zoom", "teams", "meet.google", "webex", "facetime", "huddle", "discord call"]
        .iter()
        .any(|k| combined.contains(k))
    {
        return "meeting";
    }
    if ["code", "cursor", "zed", "idea", "pycharm", "clion", "rustrover", "neovim", "nvim", "vim", "emacs", "xcode"]
        .iter()
        .any(|k| combined.contains(k))
    {
        return "ide";
    }
    if ["terminal", "iterm", "alacritty", "kitty", "wezterm", "konsole", "gnome-terminal", "powershell", "wt.exe"]
        .iter()
        .any(|k| combined.contains(k))
    {
        return "terminal";
    }
    if ["chrome", "firefox", "safari", "edge", "brave", "arc", "zen"]
        .iter()
        .any(|k| combined.contains(k))
    {
        return "browser";
    }
    "general"
}

/// Computes Horvitz Cost of Interruption (`0.0..=1.0`) from Tier-0 desktop focus state.
pub fn compute_coi(idle_seconds: u64, is_fullscreen: bool, in_call_or_dnd: bool, category: &str) -> f64 {
    if in_call_or_dnd || category == "meeting" {
        return 0.95;
    }
    if is_fullscreen {
        return 0.85;
    }
    if idle_seconds >= 120 {
        return 0.15;
    }
    match category {
        "ide" | "terminal" => {
            if idle_seconds < 15 {
                0.78
            } else {
                0.52
            }
        }
        "blocked" => 0.90,
        "browser" => {
            if idle_seconds < 15 {
                0.62
            } else {
                0.40
            }
        }
        _ => 0.35,
    }
}

/// Zero-pixel OS idle-time probe used by background activity polling without reading foreground window titles.
pub fn probe_os_idle_seconds() -> u64 {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct LastInputInfo {
            cb_size: u32,
            dw_time: u32,
        }
        #[link(name = "user32")]
        extern "system" {
            fn GetLastInputInfo(plii: *mut LastInputInfo) -> i32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetTickCount() -> u32;
        }
        unsafe {
            let mut lii = LastInputInfo {
                cb_size: std::mem::size_of::<LastInputInfo>() as u32,
                dw_time: 0,
            };
            if GetLastInputInfo(&mut lii) != 0 {
                return (GetTickCount().wrapping_sub(lii.dw_time) / 1000) as u64;
            }
            return 0;
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("ioreg")
            .args(["-r", "-d", "1", "-c", "IOHIDSystem"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    if line.contains("\"HIDIdleTime\"") {
                        if let Some(num_str) = line.split('=').nth(1) {
                            if let Ok(ns) = num_str.trim().parse::<u64>() {
                                return ns / 1_000_000_000;
                            }
                        }
                    }
                }
            }
        }
        return 0;
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = Command::new("xprintidle")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                if let Ok(ms) = String::from_utf8_lossy(&out.stdout).trim().parse::<u64>() {
                    return ms / 1000;
                }
            }
        }
        return 0;
    }

    #[allow(unreachable_code)]
    0
}

/// On-demand foreground window metadata probe used strictly on explicit user-triggered window capture.
pub fn probe_os_foreground_window() -> (String, String) {
    #[cfg(windows)]
    {
        #[link(name = "user32")]
        extern "system" {
            fn GetForegroundWindow() -> isize;
            fn GetWindowTextW(hwnd: isize, lp_string: *mut u16, n_max_count: i32) -> i32;
        }
        unsafe {
            let hwnd = GetForegroundWindow();
            let mut buf = [0u16; 256];
            let title = if hwnd != 0 {
                let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
                if len > 0 {
                    String::from_utf16_lossy(&buf[..len as usize])
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
            return (String::new(), title);
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mut front_app = String::new();
        if let Ok(out) = Command::new("osascript")
            .args([
                "-e",
                "tell application \"System Events\" to get name of first application process whose frontmost is true",
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                front_app = String::from_utf8_lossy(&out.stdout).trim().to_string();
            }
        }
        return (front_app, String::new());
    }

    #[cfg(target_os = "linux")]
    {
        let mut win_title = String::new();
        if let Ok(out) = Command::new("xdotool")
            .args(["getactivewindow", "getwindowname"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                win_title = String::from_utf8_lossy(&out.stdout).trim().to_string();
            }
        }
        return (String::new(), win_title);
    }

    #[allow(unreachable_code)]
    (String::new(), String::new())
}

/// Probes Linux D-Bus `org.kde.StatusNotifierWatcher` or `org.freedesktop.StatusNotifierWatcher` so tray mode
/// is enabled only when a real system tray host is listening on the session bus.
#[cfg(target_os = "linux")]
pub fn linux_tray_watcher_available() -> bool {
    let probe = Command::new("dbus-send")
        .args([
            "--session",
            "--dest=org.freedesktop.DBus",
            "--type=method_call",
            "--print-reply",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus.ListNames",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    if let Ok(out) = probe {
        if out.status.success() {
            let names = String::from_utf8_lossy(&out.stdout);
            return names.contains("StatusNotifierWatcher") || names.contains("org.freedesktop.StatusNotifier");
        }
    }
    false
}

/// Generates `byte_len` cryptographically unpredictable random bytes encoded as lowercase hex (`2 * byte_len` chars).
pub fn generate_hex_secret(byte_len: usize) -> String {
    let raw = fill_random_bytes(byte_len);
    bytes_to_hex(&raw)
}

pub fn fill_random_bytes(byte_len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; byte_len];
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(&mut buf).is_ok() {
                return buf;
            }
        }
    }
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut core::ffi::c_void,
                pb_buffer: *mut u8,
                cb_buffer: u32,
                dw_flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        if !buf.is_empty() && buf.len() <= u32::MAX as usize {
            let status = unsafe {
                BCryptGenRandom(
                    core::ptr::null_mut(),
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    BCRYPT_USE_SYSTEM_PREFERRED_RNG,
                )
            };
            if status == 0 {
                return buf;
            }
        }
    }
    // Cross-platform fallback mixing OS-seeded `RandomState` SipHash13 instances, process id, and high-res clock.
    for (idx, slot) in buf.iter_mut().enumerate() {
        let state = RandomState::new();
        let mut hasher = state.build_hasher();
        hasher.write_usize(idx);
        hasher.write_u32(std::process::id());
        hasher.write_u64(ENTROPY_COUNTER.fetch_add(1, Ordering::Relaxed));
        if let Ok(dur) = SystemTime::now().duration_since(UNIX_EPOCH) {
            hasher.write_u128(dur.as_nanos());
        }
        let mixed = hasher.finish();
        *slot = (mixed ^ (mixed >> 24) ^ (mixed >> 48)) as u8;
    }
    buf
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    let trimmed = hex.trim();
    if trimmed.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        let byte_str = trimmed.get(i * 2..i * 2 + 2)?;
        *slot = u8::from_str_radix(byte_str, 16).ok()?;
    }
    Some(out)
}

#[cfg(windows)]
mod win_dpapi {
    use core::ffi::c_void;

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x01;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    /// Protects bytes using native Win32 CurrentUser DPAPI without spawning any shell subprocess.
    /// Produces the same DPAPI blob format as .NET `ProtectedData.Protect(bytes, null, CurrentUser)`.
    pub fn protect(plain: &[u8]) -> Option<Vec<u8>> {
        if plain.is_empty() || plain.len() > u32::MAX as usize {
            return None;
        }
        let mut input_buf = plain.to_vec();
        let data_in = DataBlob {
            cb_data: input_buf.len() as u32,
            pb_data: input_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &data_in,
                core::ptr::null(),
                core::ptr::null(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        for byte in &mut input_buf {
            unsafe {
                core::ptr::write_volatile(byte, 0);
            }
        }
        if ok == 0 || data_out.pb_data.is_null() || data_out.cb_data == 0 {
            return None;
        }
        let result = unsafe {
            let slice = core::slice::from_raw_parts(data_out.pb_data, data_out.cb_data as usize);
            let out = slice.to_vec();
            LocalFree(data_out.pb_data as *mut c_void);
            out
        };
        Some(result)
    }

    /// Unprotects bytes previously encrypted with CurrentUser DPAPI directly via Crypt32.dll.
    pub fn unprotect(encrypted: &[u8]) -> Option<Vec<u8>> {
        if encrypted.is_empty() || encrypted.len() > u32::MAX as usize {
            return None;
        }
        let mut input_buf = encrypted.to_vec();
        let data_in = DataBlob {
            cb_data: input_buf.len() as u32,
            pb_data: input_buf.as_mut_ptr(),
        };
        let mut data_out = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &data_in,
                core::ptr::null_mut(),
                core::ptr::null(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        if ok == 0 || data_out.pb_data.is_null() || data_out.cb_data == 0 {
            return None;
        }
        let result = unsafe {
            let slice = core::slice::from_raw_parts_mut(data_out.pb_data, data_out.cb_data as usize);
            let out = slice.to_vec();
            for byte in slice.iter_mut() {
                core::ptr::write_volatile(byte, 0);
            }
            LocalFree(data_out.pb_data as *mut c_void);
            out
        };
        Some(result)
    }
}

/// Loads or creates the 256-bit AES-256-GCM master key via the OS keychain (`security` on macOS,
/// `secret-tool` on Linux, Windows `CurrentUser` DPAPI vault on Windows, or `0o600` local fallback).
pub fn load_or_create_master_key(data_dir: Option<&Path>) -> Option<[u8; 32]> {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("security")
            .args(["find-generic-password", "-s", "app.ancilla.master-key", "-a", "ancilla", "-w"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                if let Some(existing) = decode_hex_32(&String::from_utf8_lossy(&out.stdout)) {
                    return Some(existing);
                }
            }
        }
        let generated_hex = generate_hex_secret(32);
        if let Some(created) = decode_hex_32(&generated_hex) {
            if let Ok(st) = Command::new("security")
                .args([
                    "add-generic-password",
                    "-U",
                    "-s",
                    "app.ancilla.master-key",
                    "-a",
                    "ancilla",
                    "-w",
                    &generated_hex,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
            {
                if st.success() {
                    return Some(created);
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        use std::io::Write;
        if let Ok(out) = Command::new("secret-tool")
            .args(["lookup", "service", "app.ancilla.master-key", "account", "ancilla"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                if let Some(existing) = decode_hex_32(&String::from_utf8_lossy(&out.stdout)) {
                    return Some(existing);
                }
            }
        }
        let generated_hex = generate_hex_secret(32);
        if let Some(created) = decode_hex_32(&generated_hex) {
            if let Ok(mut child) = Command::new("secret-tool")
                .args([
                    "store",
                    "--label=Ancilla Master Key",
                    "service",
                    "app.ancilla.master-key",
                    "account",
                    "ancilla",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(generated_hex.as_bytes());
                }
                if child.wait().map(|s| s.success()).unwrap_or(false) {
                    return Some(created);
                }
            }
        }
    }

    let dir = data_dir?;

    #[cfg(windows)]
    {
        let dpapi_path = dir.join(".master-key.dpapi");
        if dpapi_path.is_file() {
            if let Ok(encrypted) = std::fs::read(&dpapi_path) {
                if let Some(mut decrypted) = win_dpapi::unprotect(&encrypted) {
                    let existing = std::str::from_utf8(&decrypted).ok().and_then(decode_hex_32);
                    for byte in &mut decrypted {
                        unsafe {
                            core::ptr::write_volatile(byte, 0);
                        }
                    }
                    if let Some(existing) = existing {
                        return Some(existing);
                    }
                }
            }
        }
        let generated_hex = generate_hex_secret(32);
        if let Some(created) = decode_hex_32(&generated_hex) {
            if let Some(protected) = win_dpapi::protect(generated_hex.as_bytes()) {
                if std::fs::write(&dpapi_path, &protected).is_ok() && dpapi_path.is_file() {
                    return Some(created);
                }
            }
        }
    }

    let vault_path = dir.join(".master-key");
    if let Ok(existing_text) = std::fs::read_to_string(&vault_path) {
        if let Some(existing) = decode_hex_32(&existing_text) {
            return Some(existing);
        }
    }
    let generated_hex = generate_hex_secret(32);
    let created = decode_hex_32(&generated_hex)?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&vault_path)
        {
            let _ = f.write_all(generated_hex.as_bytes());
            let _ = f.sync_all();
            return Some(created);
        }
    }
    #[cfg(not(unix))]
    {
        if std::fs::write(&vault_path, generated_hex.as_bytes()).is_ok() {
            return Some(created);
        }
    }
    Some(created)
}

/// Creates a memory-only anonymous Unix stream pair carrying the 256-bit master key (`fd >= 3`, `FD_CLOEXEC`)
/// so `--master-key-fd <fd>` delivers the key to `server.cjs` without touching the filesystem or `stdin` (`fd 0`).
#[cfg(unix)]
#[forbid(unsafe_code)]
pub fn create_master_key_pipe(key: &[u8; 32]) -> Option<std::fs::File> {
    use std::io::Write;
    use std::net::Shutdown;
    use std::os::fd::{AsRawFd, OwnedFd};
    use std::os::unix::net::UnixStream;

    let mut low_fd_guards: Vec<(UnixStream, UnixStream)> = Vec::new();
    for _ in 0..4 {
        let (reader, mut writer) = UnixStream::pair().ok()?;
        if reader.as_raw_fd() < 3 {
            low_fd_guards.push((reader, writer));
            continue;
        }
        let hex = bytes_to_hex(key);
        writer.write_all(hex.as_bytes()).ok()?;
        let _ = writer.shutdown(Shutdown::Write);
        drop(writer);
        drop(low_fd_guards);
        return Some(std::fs::File::from(OwnedFd::from(reader)));
    }
    None
}

/// Writes an exclusive one-time `0o600` handoff file for `--master-key-file` that `server.cjs` wipes and unlinks at startup.
pub fn write_one_time_master_key_file(data_dir: Option<&Path>, key: &[u8; 32]) -> Option<PathBuf> {
    use std::io::Write;

    let base_dir = data_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    let path = base_dir.join(format!(
        ".ancilla-mk-{}-{}.tmp",
        std::process::id(),
        generate_hex_secret(12)
    ));
    let hex = bytes_to_hex(key);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&path).ok()?;
    file.write_all(hex.as_bytes()).ok()?;
    let _ = file.sync_all();
    Some(path)
}

/// Zero-overwrites and removes a one-time `--master-key-file` handoff file if startup ended before child consumption.
pub fn wipe_and_remove_master_key_file(path: &Path) {
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new().write(true).open(path) {
        let _ = file.write_all(&[0u8; 64]);
        let _ = file.sync_all();
    }
    let _ = std::fs::remove_file(path);
}

#[tauri::command]
pub fn desktop_activity_snapshot(
    idle_seconds: Option<u64>,
    is_fullscreen: Option<bool>,
    in_call_or_dnd: Option<bool>,
    app_name: Option<String>,
    window_title: Option<String>,
) -> ActivitySnapshot {
    // Background activity polling reads idle time only (avoiding periodic foreground-window polling).
    let idle = idle_seconds.unwrap_or_else(probe_os_idle_seconds);
    let fullscreen = is_fullscreen.unwrap_or(false);
    let dnd = in_call_or_dnd.unwrap_or(false);
    let app = app_name.unwrap_or_default();
    let title = window_title.unwrap_or_default();
    let blocked = is_blocked_window(&app, &title);
    let category = classify_app_category(&app, &title).to_string();
    let coi = compute_coi(idle, fullscreen, dnd, &category);
    ActivitySnapshot {
        idle_seconds: idle,
        is_fullscreen: fullscreen,
        in_call_or_dnd: dnd,
        app_category: category,
        coi,
        blocked_for_capture: blocked,
    }
}

#[tauri::command]
pub fn capture_active_window_context(app_name: String, window_title: String) -> WindowContextCapture {
    let (resolved_app, resolved_title) = if app_name.trim().is_empty() && window_title.trim().is_empty() {
        probe_os_foreground_window()
    } else {
        (app_name, window_title)
    };
    if is_blocked_window(&resolved_app, &resolved_title) {
        return WindowContextCapture {
            ok: false,
            blocked: true,
            reason: Some("Capture refused: sensitive credential, private browsing, or banking window.".to_string()),
            app_name: String::new(),
            window_title: String::new(),
            category: "blocked".to_string(),
        };
    }
    let category = classify_app_category(&resolved_app, &resolved_title).to_string();
    WindowContextCapture {
        ok: true,
        blocked: false,
        reason: None,
        app_name: resolved_app,
        window_title: resolved_title,
        category,
    }
}

/// Idle WebView teardown delay when `"main"` is hidden in Resident Tray Mode with no active voice call.
pub const IDLE_WEBVIEW_TEARDOWN_DELAY: Duration = Duration::from_secs(60);

#[cfg(test)]
mod tests {
    use super::{
        capture_active_window_context, classify_app_category, compute_coi, decode_hex_32, desktop_activity_snapshot,
        generate_hex_secret, is_blocked_window, load_or_create_master_key, wipe_and_remove_master_key_file,
        write_one_time_master_key_file,
    };

    #[test]
    fn desktop_activity_snapshot_uses_explicit_overrides_without_foreground_probing() {
        let idle_snap = desktop_activity_snapshot(Some(180), Some(false), Some(false), None, None);
        assert_eq!(idle_snap.idle_seconds, 180);
        assert_eq!(idle_snap.app_category, "general");
        assert!(!idle_snap.blocked_for_capture);
        assert!(idle_snap.coi < 0.3);

        let blocked_snap = desktop_activity_snapshot(
            Some(5),
            Some(false),
            Some(false),
            Some("1Password".to_string()),
            Some("Vault".to_string()),
        );
        assert_eq!(blocked_snap.app_category, "blocked");
        assert!(blocked_snap.blocked_for_capture);
        assert!(blocked_snap.coi >= 0.9);
    }

    #[test]
    fn capture_active_window_context_refuses_sensitive_and_classifies_normal_windows() {
        let blocked = capture_active_window_context("1Password".to_string(), "Vault".to_string());
        assert!(!blocked.ok);
        assert!(blocked.blocked);
        assert_eq!(blocked.category, "blocked");
        assert!(blocked.app_name.is_empty());
        assert!(blocked.window_title.is_empty());

        let allowed = capture_active_window_context("Code".to_string(), "main.rs".to_string());
        assert!(allowed.ok);
        assert!(!allowed.blocked);
        assert_eq!(allowed.category, "ide");
        assert_eq!(allowed.app_name, "Code");
        assert_eq!(allowed.window_title, "main.rs");
    }

    #[test]
    fn blocks_password_managers_private_browsing_and_banking_windows() {
        assert!(is_blocked_window("1Password", "Vault"));
        assert!(is_blocked_window("Bitwarden", "All Items"));
        assert!(is_blocked_window("KeePassXC", "Passwords.kdbx"));
        assert!(is_blocked_window("Google Chrome", "Account - Incognito"));
        assert!(is_blocked_window("Firefox", "Mozilla Firefox (Private Browsing)"));
        assert!(is_blocked_window("Safari", "Online Banking Sign In"));
        assert!(!is_blocked_window("Code", "server.ts - ancilla - Visual Studio Code"));
    }

    #[test]
    fn classifies_app_categories_and_computes_coi_monotonically() {
        assert_eq!(classify_app_category("Code", "main.rs"), "ide");
        assert_eq!(classify_app_category("Alacritty", "zsh"), "terminal");
        assert_eq!(classify_app_category("Zoom", "Team Standup"), "meeting");
        assert_eq!(classify_app_category("1Password", "Unlock"), "blocked");

        let meeting_coi = compute_coi(0, false, true, "meeting");
        let focused_ide_coi = compute_coi(5, false, false, "ide");
        let idle_coi = compute_coi(300, false, false, "ide");
        assert!(meeting_coi >= 0.9);
        assert!(focused_ide_coi >= 0.7);
        assert!(idle_coi < 0.3);
    }

    #[test]
    fn generates_distinct_256_bit_secrets_and_roundtrips_master_key_handoff() {
        let a = generate_hex_secret(32);
        let b = generate_hex_secret(32);
        assert_eq!(a.len(), 64);
        assert_eq!(b.len(), 64);
        assert_ne!(a, b);
        assert!(decode_hex_32(&a).is_some());

        let dir = std::env::temp_dir().join(format!("ancilla-mk-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let key = load_or_create_master_key(Some(&dir)).unwrap();
        let handoff = write_one_time_master_key_file(Some(&dir), &key).unwrap();
        let handoff_second = write_one_time_master_key_file(Some(&dir), &key).unwrap();
        assert!(handoff.is_file());
        assert_ne!(handoff, handoff_second);
        wipe_and_remove_master_key_file(&handoff);
        wipe_and_remove_master_key_file(&handoff_second);
        assert!(!handoff.exists());
        assert!(!handoff_second.exists());
        #[cfg(unix)]
        {
            use std::io::Read;
            use std::os::fd::AsRawFd;
            for candidate in [key, [0u8; 32], [0xffu8; 32]] {
                let mut pipe_read = super::create_master_key_pipe(&candidate).expect("master key stream");
                assert!(pipe_read.as_raw_fd() >= 3);
                let mut delivered = String::new();
                pipe_read
                    .read_to_string(&mut delivered)
                    .expect("read master key stream to EOF");
                assert_eq!(delivered.len(), 64);
                assert_eq!(decode_hex_32(&delivered), Some(candidate));
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

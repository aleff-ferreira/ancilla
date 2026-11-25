//! Zero-pixel desktop activity sensor, pre-OCR window blocklist, and OS vault key management.
//!
//! Tier 0 tracks idle/focus categories (`< 0.5%` CPU, zero pixels recorded) to compute Cost of Interruption (`COI`).
//! Tier 1 window context capture runs strictly on explicit user request and refuses sensitive password/banking/private windows.

use serde::{Deserialize, Serialize};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::{Path, PathBuf};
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

/// Zero-pixel OS idle and foreground window probe used when caller overrides are `None`.
pub fn probe_os_activity() -> (u64, String, String) {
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
            fn GetForegroundWindow() -> isize;
            fn GetWindowTextW(hwnd: isize, lp_string: *mut u16, n_max_count: i32) -> i32;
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
            let idle_secs = if GetLastInputInfo(&mut lii) != 0 {
                (GetTickCount().wrapping_sub(lii.dw_time) / 1000) as u64
            } else {
                0
            };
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
            return (idle_secs, String::new(), title);
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mut idle_secs = 0u64;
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
                                idle_secs = ns / 1_000_000_000;
                                break;
                            }
                        }
                    }
                }
            }
        }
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
        return (idle_secs, front_app, String::new());
    }

    #[cfg(target_os = "linux")]
    {
        let mut idle_secs = 0u64;
        if let Ok(out) = Command::new("xprintidle")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                if let Ok(ms) = String::from_utf8_lossy(&out.stdout).trim().parse::<u64>() {
                    idle_secs = ms / 1000;
                }
            }
        }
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
        return (idle_secs, String::new(), win_title);
    }

    #[allow(unreachable_code)]
    (0, String::new(), String::new())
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
fn powershell_hidden() -> Command {
    use std::os::windows::process::CommandExt;
    const FLAG_CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new("powershell.exe");
    cmd.creation_flags(FLAG_CREATE_NO_WINDOW);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command"]);
    cmd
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
            if let Ok(out) = powershell_hidden()
                .arg("Add-Type -AssemblyName System.Security; $enc = [IO.File]::ReadAllBytes($env:ANCILLA_DPAPI_FILE); $raw = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::ASCII.GetString($raw))")
                .env("ANCILLA_DPAPI_FILE", &dpapi_path)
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
        }
        let generated_hex = generate_hex_secret(32);
        if let Some(created) = decode_hex_32(&generated_hex) {
            if let Ok(st) = powershell_hidden()
                .arg("Add-Type -AssemblyName System.Security; $raw = [Text.Encoding]::ASCII.GetBytes($env:ANCILLA_DPAPI_HEX); $enc = [Security.Cryptography.ProtectedData]::Protect($raw, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); [IO.File]::WriteAllBytes($env:ANCILLA_DPAPI_FILE, $enc)")
                .env("ANCILLA_DPAPI_FILE", &dpapi_path)
                .env("ANCILLA_DPAPI_HEX", &generated_hex)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
            {
                if st.success() && dpapi_path.is_file() {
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
    let probed = if idle_seconds.is_none() || (app_name.is_none() && window_title.is_none()) {
        Some(probe_os_activity())
    } else {
        None
    };
    let idle = idle_seconds.unwrap_or_else(|| probed.as_ref().map(|p| p.0).unwrap_or(0));
    let fullscreen = is_fullscreen.unwrap_or(false);
    let dnd = in_call_or_dnd.unwrap_or(false);
    let app = app_name.unwrap_or_else(|| probed.as_ref().map(|p| p.1.clone()).unwrap_or_default());
    let title = window_title.unwrap_or_else(|| probed.as_ref().map(|p| p.2.clone()).unwrap_or_default());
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
        let (_, p_app, p_title) = probe_os_activity();
        (p_app, p_title)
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
        classify_app_category, compute_coi, decode_hex_32, generate_hex_secret, is_blocked_window,
        load_or_create_master_key, wipe_and_remove_master_key_file, write_one_time_master_key_file,
    };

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

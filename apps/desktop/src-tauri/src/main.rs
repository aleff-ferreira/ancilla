// Ancilla native desktop host application (Tauri 2).
// Configured with Windows GUI subsystem to prevent terminal console flashing.
#![windows_subsystem = "windows"]

use std::ffi::{OsStr, OsString};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};
#[cfg(target_os = "macos")]
use tauri::Emitter;

mod activity;
#[cfg(target_os = "linux")]
mod linux_desktop;
#[cfg(target_os = "linux")]
mod linux_page;
#[cfg(target_os = "linux")]
mod single_instance;

/// The local server and the write end of its stdin. The pipe is kept until a close that ends the window: the server
/// closes itself when the pipe ends (`STDIN_WATCHDOG_FLAG`), which happens when that close is asked for
/// (`end_server_input`), when the quit drops it here and, with no help from anyone, when this process dies, so a
/// sidecar never outlives a shell killed in Task Manager.
struct Sidecar {
    child: Child,
    stdin: Option<ChildStdin>,
}

/// What a graceful stop ended with: the server's own exit, or the kill after the grace. The quit does not act on
/// the code (the server is gone either way); the tests do.
#[allow(dead_code)]
enum StopOutcome {
    Exited(Option<i32>),
    Killed,
}

/// The longest a quit waits for the server to close itself before killing it: shutdown.ts gives the close
/// SHUTDOWN_DEADLINE_MS (20_000 ms; the server exits by then, 0 or 1), and the rest is the exit itself (exit hooks,
/// a process tree with wsl.exe children on Windows) on a loaded machine. A Node-side contract test reads these
/// numbers from this file, so they stay as two literals.
const SIDECAR_STOP_GRACE: Duration = Duration::from_millis(20_000 + 5_000);

/// How often a stop looks for the server's exit.
const STOP_POLL: Duration = Duration::from_millis(100);

/// Hidden server flag, passed last: close when stdin reaches its end. Only the desktop shell passes it, and the
/// server never defaults to it: stdin from /dev/null, a closed stdin and a parent that has exited all end at once,
/// so an unconditional watchdog would stop every server under systemd, Docker without -i, nohup and cron.
const STDIN_WATCHDOG_FLAG: &str = "--close-on-stdin-eof";

impl Sidecar {
    /// Spawns with a pipe to its stdin, which this handle keeps until its input is ended, the child is stopped or this
    /// process ends.
    fn spawn(cmd: &mut Command) -> std::io::Result<Sidecar> {
        let mut child = cmd.stdin(Stdio::piped()).spawn()?;
        let stdin = child.stdin.take();
        Ok(Sidecar { child, stdin })
    }

    /// The end of stdin without the wait: the server begins its own close, and a later stop waits for it.
    fn end_input(&mut self) {
        drop(self.stdin.take());
    }

    /// The updater's exit, the Linux reopen and the resource drop: at once, and waited for, so the port is free
    /// and node.exe is closed before the installer replaces it or the next copy starts.
    fn kill_and_wait(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    /// The quit path: end of stdin, then the server's own close (its deadline is inside `grace`), then the kill.
    fn stop_gracefully(mut self, grace: Duration) -> StopOutcome {
        drop(self.stdin.take());
        let started = Instant::now();
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return StopOutcome::Exited(status.code()),
                Ok(None) if started.elapsed() < grace => std::thread::sleep(STOP_POLL),
                _ => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    return StopOutcome::Killed;
                }
            }
        }
    }
}

struct ServerChild(Arc<Mutex<Option<Sidecar>>>);

/// Tells the server to close as soon as its window is asked to close and will go, not once it has gone: an
/// AppImage's window goes only after its page has had its say (the updater's close listener), and until the server
/// is told, a copy of Ancilla opened meanwhile finds it live, is refused and shows that Ancilla is already open. The
/// quit itself still begins when the window is destroyed.
fn end_server_input(slot: &Mutex<Option<Sidecar>>) {
    if let Some(sidecar) = locked(slot).as_mut() {
        sidecar.end_input();
    }
}

/// Stops the local server, killed and waited for, when Tauri clears its resources (`cleanup_before_exit`): on
/// every exit, and right before the updater quits the app to run the installer, since the updater builder the
/// plugin's `check` command uses registers that cleanup as its `on_before_exit` (tauri-plugin-updater 2.11,
/// `updater_builder`); the plugin offers no other hook. The wait is what lets the NSIS installer replace
/// node.exe. A normal quit has already stopped the server from the window's Destroyed handler, and finds nothing.
struct ServerGuard(Arc<Mutex<Option<Sidecar>>>);

impl tauri::Resource for ServerGuard {}

impl Drop for ServerGuard {
    fn drop(&mut self) {
        let taken = locked(&self.0).take();
        if let Some(sidecar) = taken {
            sidecar.kill_and_wait();
        }
    }
}

/// A poisoned lock holds nothing the next user cannot read; the thread that poisoned it is the one that failed.
fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Where the quit is. A stop begins once, from the window's Destroyed handler; while it runs the event loop is
/// kept open (`prevent_exit`) with no window, and the stop thread ends the app when the server has closed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum QuitPhase {
    #[default]
    Idle,
    Stopping,
    Stopped,
}

/// What `Quit::begin` found: something to stop, nothing (the quit is over at once), or a quit already begun.
enum Began<T> {
    Stop(T),
    Nothing,
    Already,
}

/// What the Exit event does with the sidecar it finds: stop it gracefully (an exit that no window's close began),
/// kill it and wait (an exit that asked for no graceful stop), or nothing (a stop already ran).
enum AtExit<T> {
    Stop(T),
    Kill(T),
    Nothing,
}

/// A second launch that was answered with the window this long before the window's close was asked for counts as one
/// during the close: the two can reach the app in the other order, and nobody closes a window this soon.
const LAUNCH_BEFORE_CLOSE: Duration = Duration::from_millis(500);

fn during_close(launched: Instant, close_asked: Instant) -> bool {
    launched + LAUNCH_BEFORE_CLOSE >= close_asked
}

/// The main window does not go as soon as it is asked to: the page may install an update first, and only the window's
/// end begins the quit. A second launch in between is answered with a window that is about to go, so the times tell
/// whether it was meant for the next copy.
#[derive(Default)]
struct WindowUse {
    close_asked: Option<Instant>,
    launch: Option<(Instant, Command)>,
}

#[derive(Default)]
struct Quit {
    phase: Mutex<QuitPhase>,
    /// Set by the Linux reopen before `app.exit`, and by an exit with a code other than 0 (the updater's, a
    /// restart's): those are not user quits and get no graceful stop.
    immediate: AtomicBool,
    /// Set on `RunEvent::ExitRequested` (`Cmd+Q`) and Tray *Quit Ancilla* so `WindowEvent::CloseRequested` allows
    /// `"main"` to close instead of hiding to tray.
    allow_window_destroy: AtomicBool,
    /// A copy of Ancilla to start from the Exit event, once the sidecar is dead and the plugins have let go of
    /// their names: the Linux reopen.
    relaunch: Mutex<Option<Command>>,
    /// Tells whether a second launch is started from there as well.
    window: Mutex<WindowUse>,
}

impl Quit {
    /// The one transition out of Idle. `take` runs under the lock, so a sidecar handed over here is never also
    /// kept by a boot that saw Idle a moment earlier (`admit`).
    fn begin<T>(&self, take: impl FnOnce() -> Option<T>) -> Began<T> {
        let mut phase = locked(&self.phase);
        if *phase != QuitPhase::Idle {
            return Began::Already;
        }
        locked(&self.window).close_asked.get_or_insert_with(Instant::now);
        match take() {
            Some(running) => {
                *phase = QuitPhase::Stopping;
                Began::Stop(running)
            }
            None => {
                *phase = QuitPhase::Stopped;
                Began::Nothing
            }
        }
    }

    fn finish(&self) {
        *locked(&self.phase) = QuitPhase::Stopped;
    }

    fn phase(&self) -> QuitPhase {
        *locked(&self.phase)
    }

    /// Keeps `value` through `store` while no quit has begun; hands it back otherwise, for the caller to end.
    fn admit<T>(&self, value: T, store: impl FnOnce(T)) -> Option<T> {
        let phase = locked(&self.phase);
        if *phase != QuitPhase::Idle {
            return Some(value);
        }
        store(value);
        None
    }

    fn remember_relaunch(&self, command: Command) {
        *locked(&self.relaunch) = Some(command);
    }

    /// The main window was asked to close. `goes` is false when it hides in the tray instead.
    fn close_asked(&self, goes: bool) {
        locked(&self.window).close_asked = goes.then(Instant::now);
    }

    fn remember_launch(&self, command: Command) {
        locked(&self.window).launch = Some((Instant::now(), command));
    }

    /// The copy to start once this one is over: the reopen, or a second launch that came while this copy was on its
    /// way out. An exit that is not a user quit has a successor of its own.
    fn take_relaunch(&self) -> Option<Command> {
        let reopen = locked(&self.relaunch).take();
        let WindowUse { close_asked, launch } = std::mem::take(&mut *locked(&self.window));
        let late = launch.filter(|(at, _)| !self.exits_at_once() && close_asked.is_some_and(|asked| during_close(*at, asked)));
        reopen.or(late.map(|(_, command)| command))
    }

    /// The Exit event's share of the quit. macOS ends a Dock Quit with `terminate:`, which tao delivers as the Exit
    /// event alone, with no ExitRequested and no window close before it; no stop has begun then, and none is
    /// coming, so it runs here (no window remains, and blocking the main thread is acceptable). An exit that asked
    /// for no graceful stop kills the sidecar and waits for it instead. Either way the sidecar is gone before a
    /// copy of Ancilla is started from this event.
    fn at_exit<T>(&self, take: impl FnOnce() -> Option<T>) -> AtExit<T> {
        if self.exits_at_once() {
            return take().map_or(AtExit::Nothing, AtExit::Kill);
        }
        match self.begin(take) {
            Began::Stop(running) => AtExit::Stop(running),
            Began::Nothing | Began::Already => AtExit::Nothing,
        }
    }

    /// An exit that is not a user quit: the Linux reopen, the updater's, a restart's.
    fn exit_at_once(&self) {
        self.immediate.store(true, Ordering::SeqCst);
    }

    fn exits_at_once(&self) -> bool {
        self.immediate.load(Ordering::SeqCst)
    }

    fn allow_destroy(&self) {
        self.allow_window_destroy.store(true, Ordering::SeqCst);
    }

    fn allows_destroy(&self) -> bool {
        self.allow_window_destroy.load(Ordering::SeqCst)
    }
}

#[derive(Default)]
struct ResidentState {
    /// Set once setup has made the first window. A launch forwarded before then has nothing to bring forward.
    window_made: AtomicBool,
    tray_ready: AtomicBool,
    voice_call_active: AtomicBool,
    linux_camera_consent: AtomicBool,
    tearing_down_webview: AtomicBool,
    suppress_last_window_exit: AtomicBool,
    /// The main window's page holds a downloaded update (`keep_window_for_update`).
    update_downloaded: AtomicBool,
    reattached_external: AtomicBool,
    hidden_seq: AtomicU64,
    authenticated_url: Mutex<Option<String>>,
}

impl ResidentState {
    fn is_tray_ready(&self) -> bool {
        self.tray_ready.load(Ordering::SeqCst)
    }

    fn set_tray_ready(&self, ready: bool) {
        self.tray_ready.store(ready, Ordering::SeqCst);
    }

    fn is_voice_call_active(&self) -> bool {
        self.voice_call_active.load(Ordering::SeqCst)
    }

    fn bump_hidden_seq(&self) -> u64 {
        self.hidden_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn current_hidden_seq(&self) -> u64 {
        self.hidden_seq.load(Ordering::SeqCst)
    }

    fn mark_webview_teardown(&self) {
        self.tearing_down_webview.store(true, Ordering::SeqCst);
    }

    fn take_webview_teardown(&self) -> bool {
        self.tearing_down_webview.swap(false, Ordering::SeqCst)
    }

    fn mark_suppress_last_window_exit(&self) {
        self.suppress_last_window_exit.store(true, Ordering::SeqCst);
    }

    fn clear_suppress_last_window_exit(&self) {
        self.suppress_last_window_exit.store(false, Ordering::SeqCst);
    }

    fn take_suppress_last_window_exit(&self) -> bool {
        self.suppress_last_window_exit.swap(false, Ordering::SeqCst)
    }

    fn has_active_backend(&self) -> bool {
        locked(&self.authenticated_url).is_some()
    }

    fn should_hide_main_to_tray(&self, quit: &Quit) -> bool {
        !cfg!(windows) && self.is_tray_ready() && self.has_active_backend() && !quit.allows_destroy() && quit.phase() == QuitPhase::Idle
    }

    /// Whether a close of this window only hides it: the main window while a tray can bring it back, the companion HUD
    /// until a quit. The page asks too (`close_hides_window`), because Tauri hands it the same close request.
    fn close_hides(&self, label: &str, quit: &Quit) -> bool {
        match label {
            "main" => self.should_hide_main_to_tray(quit),
            "companion-hud" => !quit.allows_destroy() && quit.phase() == QuitPhase::Idle,
            _ => false,
        }
    }

    /// Whether the idle teardown leaves the hidden main window's webview alone: a call is going on in it, or it holds
    /// an update that the close that quits is to install.
    fn keeps_hidden_webview(&self) -> bool {
        self.is_voice_call_active() || self.update_downloaded.load(Ordering::SeqCst)
    }
}

/// Crisp 16x16 RGBA tray glyph (amber-on-charcoal companion badge) requiring zero external image decoder crates.
static TRAY_ICON_RGBA: [u8; 16 * 16 * 4] = {
    let mut px = [0u8; 16 * 16 * 4];
    let mut y = 0usize;
    while y < 16 {
        let mut x = 0usize;
        while x < 16 {
            let idx = (y * 16 + x) * 4;
            let dx = (x as i32) - 7;
            let dy = (y as i32) - 7;
            let dist2 = dx * dx + dy * dy;
            if dist2 <= 20 {
                px[idx] = 245;
                px[idx + 1] = 176;
                px[idx + 2] = 65;
                px[idx + 3] = 255;
            } else if dist2 <= 45 {
                px[idx] = 36;
                px[idx + 1] = 40;
                px[idx + 2] = 48;
                px[idx + 3] = 240;
            }
            x += 1;
        }
        y += 1;
    }
    px
};

/// Begins the graceful stop once, on its own thread; the window is already gone when this runs. Later calls do
/// nothing: the stop thread ends the app itself when the server has closed or the grace has passed. Answers
/// whether a stop thread now owns the exit: with nothing to stop, nothing will end the app but the caller.
fn begin_graceful_quit(app: &tauri::AppHandle) -> bool {
    let quit = app.state::<Quit>();
    let slot = app.state::<ServerChild>().0.clone();
    let sidecar = match quit.begin(|| locked(&slot).take()) {
        Began::Stop(sidecar) => sidecar,
        Began::Nothing | Began::Already => return false,
    };
    let handle = app.clone();
    std::thread::spawn(move || {
        let _ = sidecar.stop_gracefully(SIDECAR_STOP_GRACE);
        handle.state::<Quit>().finish();
        handle.exit(0);
    });
    true
}

/// This executable with the arguments it was started with: what a second launch that arrived mid-quit asked for.
/// Under an AppImage the image itself is run, not the binary mounted from it, which goes away with this process;
/// it is started as the reopen does, with the dying mount's environment removed and, on a machine without FUSE,
/// the flag the AppImage runtime takes out of the arguments it hands on.
fn relaunch_command(app: &tauri::AppHandle) -> Option<Command> {
    let env = app.env();
    let binary = tauri::process::current_binary(&env).ok()?;
    #[cfg(target_os = "linux")]
    let mut command = if linux_desktop::installation_kind() == "appimage" {
        linux_desktop::appimage_command(binary, linux_desktop::extract_and_run_active())
    } else {
        Command::new(binary)
    };
    #[cfg(not(target_os = "linux"))]
    let mut command = Command::new(binary);
    command.args(env.args_os.iter().skip(1));
    Some(command)
}

/// A second launch, forwarded by the running copy's single-instance plugin: focus the window, and remember the launch,
/// so that a fresh copy is started once the stop is over if this one is on its way out.
fn single_instance_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_single_instance::init(|app, argv, _cwd| {
        let Some(quit) = app.try_state::<Quit>() else {
            return;
        };
        if let Some(command) = relaunch_command(app) {
            quit.remember_launch(command);
        }
        if quit.phase() != QuitPhase::Idle {
            return;
        }
        // A window made from here before setup has made the first one takes its label: setup then fails and the app
        // ends, or two windows open.
        if !app.try_state::<ResidentState>().is_some_and(|resident| resident.window_made.load(Ordering::SeqCst)) {
            return;
        }
        if argv.iter().any(|arg| arg == "--hud") {
            let _ = toggle_companion_hud_window(app);
            return;
        }
        show_or_recreate_main_window(app);
    })
}

/// Custom frame configuration: Windows renders client-side UI titlebars.
const CUSTOM_FRAME: bool = cfg!(windows);

/// Injected script signaling client UI to activate custom titlebar chrome.
const FRAME_SCRIPT: &str = "window.__ANCILLA_FRAME__ = 'custom';";

/// Injected script on macOS signaling overlay traffic lights positioning.
#[cfg(target_os = "macos")]
const OVERLAY_SCRIPT: &str = "window.__ANCILLA_TITLEBAR__ = 'overlay';";

/// Storage filename for persisting allocated HTTP server port.
const PORT_FILE: &str = "server-port";

/// The server's record of who owns the data folder, inside it: one JSON line it writes on start and removes on
/// close. Read here only after the server refused to start because another copy holds it.
const OWNER_FILE: &str = "ancilla.owner";

/// The server's exit code for "the data folder is owned by a live Ancilla": sysexits EX_TEMPFAIL, the same number
/// as EXIT_DATA_DIR_OWNED in packages/server/src/exitCodes.ts. The server wrote one line to stderr and nothing to
/// stdout; this shell shows its own page and neither retries on another port nor touches server-port.
const EXIT_DATA_DIR_OWNED: i32 = 75;

/// How long the first stdout line may take. The server's boot budget is 20 s (a wait of up to 10 s for a data
/// folder another copy is still releasing, then the store and the boot sweeps, cut when the budget ends), and a
/// slow disk adds to that; a line that is late is only late, so the wait is generous.
const READY_LINE_DEADLINE: Duration = Duration::from_secs(45);

/// server.log is the server's stderr, an inherited handle nothing in the server can rotate; the crash output of
/// node itself has to land there too. It is rotated here, before each start: above this size the previous file is
/// kept once as server.log.1 and a new one begins.
const SERVER_LOG_CAP: u64 = 8 * 1024 * 1024;

/// The style every inline page shares; the splash has its own.
const PAGE_STYLE: &str = "html{color-scheme:light dark;background:Canvas;color:CanvasText;font:14px/1.5 system-ui,sans-serif}body{margin:0;height:100vh;display:grid;place-items:center}main{max-width:420px;padding:24px}p{color:GrayText}";

/// Shown the instant the window opens, while the local server starts. System colors follow the OS theme.
const SPLASH_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Ancilla</title><style>html{color-scheme:light dark;background:Canvas;color:GrayText;font:13px system-ui,sans-serif}body{margin:0;height:100vh;display:grid;place-items:center}</style><body>Starting Ancilla</body>";

const MISSING_NODE_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Ancilla</title><style>html{color-scheme:light dark;background:Canvas;color:CanvasText;font:14px/1.5 system-ui,sans-serif}body{margin:0;height:100vh;display:grid;place-items:center}main{max-width:420px;padding:24px}p{color:GrayText}</style><main><h1 style=font-size:20px>Ancilla needs Node.js</h1><p>Ancilla could not start its local server because its bundled Node.js is missing and Node.js 22 or newer was not found on this computer. Reinstall Ancilla, or install Node.js 22 or newer, then open Ancilla again.</p></main>";

const MISSING_SERVER_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Ancilla</title><style>html{color-scheme:light dark;background:Canvas;color:CanvasText;font:14px/1.5 system-ui,sans-serif}body{margin:0;height:100vh;display:grid;place-items:center}main{max-width:420px;padding:24px}p{color:GrayText}</style><main><h1 style=font-size:20px>Ancilla is missing files</h1><p>The bundled Ancilla server was not found next to the app. Reinstall Ancilla to restore it.</p></main>";

const SERVER_FAILED_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Ancilla</title><style>html{color-scheme:light dark;background:Canvas;color:CanvasText;font:14px/1.5 system-ui,sans-serif}body{margin:0;height:100vh;display:grid;place-items:center}main{max-width:420px;padding:24px}p{color:GrayText}</style><main><h1 style=font-size:20px>Ancilla could not start</h1><p>Its local server did not come up. The server log in the Ancilla app log folder has the details. Close Ancilla and open it again to retry.</p></main>";

/// The scheme of the app's own that serves the splash and the error pages. None of them can be a `data:` address:
/// the webview rebuilds the page's address as an http request for every message a page sends to the app, a
/// plugin's start-up script sends one on load, and an address that is no http URI aborts the app (seen on
/// Linux with the "already open" page). The splash can stay up for the whole boot budget over a contended
/// data folder, so it is served the same way.
const PAGE_SCHEME: &str = "ancilla";

/// The splash's path on the scheme.
const SPLASH_PATH: &str = "/splash";

/// The error page's path on the scheme.
const ERROR_PATH: &str = "/error";

/// Where the window finds a page of the app's own: Windows reaches an app scheme through a host of that name.
fn page_url(path: &str) -> String {
    if cfg!(windows) {
        format!("http://{PAGE_SCHEME}.localhost{path}")
    } else {
        format!("{PAGE_SCHEME}://localhost{path}")
    }
}

fn splash_page_url() -> String {
    page_url(SPLASH_PATH)
}

fn error_page_url() -> String {
    page_url(ERROR_PATH)
}

/// The error page the window shows instead of the UI, set by the boot before it navigates there.
#[derive(Default)]
struct ErrorPage(Mutex<Option<String>>);

/// The answer of the app scheme for `path`: the splash, the error page that was set, or nothing: before any
/// error page was set, and for any other path.
fn page_response(path: &str, error_page: Option<String>) -> tauri::http::Response<Vec<u8>> {
    let page = match path {
        SPLASH_PATH => Some(SPLASH_PAGE.to_string()),
        ERROR_PATH => error_page,
        _ => None,
    };
    let (status, body): (u16, Vec<u8>) = match page {
        Some(html) => (200, html.into_bytes()),
        None => (404, Vec::new()),
    };
    tauri::http::Response::builder()
        .status(status)
        .header("content-type", "text/html; charset=utf-8")
        .body(body)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

/// The platform name the server writes into the owner record (Node's `process.platform`), for this build.
const NODE_PLATFORM: &str = if cfg!(windows) {
    "win32"
} else if cfg!(target_os = "macos") {
    "darwin"
} else {
    std::env::consts::OS
};

/// The owner record the server keeps in the data folder. Every field is optional: the page is built from what
/// can be read, and a record from a future build may carry more. The whole record is read so that a wrong
/// shape is noticed; the page needs only the address and the platform.
#[allow(dead_code)]
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct OwnerRecord {
    format: Option<u32>,
    instance_id: Option<String>,
    pid: Option<u64>,
    host: Option<String>,
    port: Option<u16>,
    started_at: Option<String>,
    closing_at: Option<String>,
    ancilla_version: Option<String>,
    platform: Option<String>,
    mode: Option<String>,
    token_file: Option<String>,
}

impl OwnerRecord {
    /// Where the running copy answers, when the record names a bound port and a host that can go into a link.
    fn url(&self) -> Option<String> {
        let port = self.port?;
        let host = self.host.as_deref().unwrap_or_default();
        if !host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')) {
            return None;
        }
        let host = match host {
            "" | "0.0.0.0" | "::" => "127.0.0.1".to_string(),
            v6 if v6.contains(':') && !v6.starts_with('[') => format!("[{v6}]"),
            other => other.to_string(),
        };
        Some(format!("http://{host}:{port}/"))
    }

    /// A record written on another system (a WSL command line over the Windows folder, or the reverse) names a
    /// pid of another kernel and a loopback this one cannot reach, so the server refuses it until the file is gone.
    fn from_another_platform(&self) -> bool {
        self.platform.as_deref().is_some_and(|platform| platform != NODE_PLATFORM)
    }

    /// Re-attach URL when a live same-platform resident daemon owns the data folder.
    fn resident_attach_url(&self) -> Option<String> {
        if self.from_another_platform() || self.closing_at.is_some() {
            return None;
        }
        if self.mode.as_deref() != Some("resident") {
            return None;
        }
        let base = self.url()?;
        if let Some(tf) = self.token_file.as_deref() {
            let tok = std::fs::read_to_string(tf).ok()?;
            let trimmed = tok.trim();
            if trimmed.is_empty() {
                return None;
            }
            return Some(append_token_query(&base, trimmed));
        }
        Some(base)
    }
}

fn append_token_query(base_url: &str, token: &str) -> String {
    let clean_base = base_url.trim_end_matches('/');
    format!("{clean_base}/?token={token}")
}

fn read_owner_record(data_dir: &Path) -> Option<OwnerRecord> {
    let text = std::fs::read_to_string(data_dir.join(OWNER_FILE)).ok()?;
    serde_json::from_str(text.lines().next()?).ok()
}

/// The page for a data folder another Ancilla owns. The link to the running copy stays in this window (loopback
/// addresses are never sent to the browser), so the user lands in the other copy's UI with no IPC at all.
fn owned_page(owner: Option<&OwnerRecord>) -> String {
    let open = owner
        .and_then(OwnerRecord::url)
        .map(|url| format!("<p><a href=\"{url}\">Open the running copy</a></p>"))
        .unwrap_or_default();
    let elsewhere = if owner.is_some_and(OwnerRecord::from_another_platform) {
        format!("<p>The record was written by Ancilla on another system. If no Ancilla is running there, delete the file {OWNER_FILE} in the Ancilla data folder and open Ancilla again.</p>")
    } else {
        String::new()
    };
    format!("<!doctype html><meta charset=utf-8><title>Ancilla</title><style>{PAGE_STYLE}</style><main><h1 style=font-size:20px>Ancilla is already open</h1><p>Another copy of Ancilla is using your data folder: a window on another desktop, a copy that is still closing, or an ancilla-server started by hand. Close it, then open Ancilla again.</p>{open}{elsewhere}</main>")
}

enum BootError {
    NodeMissing,
    ServerMissing,
    ServerFailed,
    /// The server exited with EXIT_DATA_DIR_OWNED; the record is what the data folder held afterwards.
    DataDirOwned(Option<OwnerRecord>),
}

impl BootError {
    /// The page's HTML, served at `error_page_url`.
    fn page(&self) -> String {
        match self {
            BootError::NodeMissing => MISSING_NODE_PAGE.to_string(),
            BootError::ServerMissing => MISSING_SERVER_PAGE.to_string(),
            BootError::ServerFailed => SERVER_FAILED_PAGE.to_string(),
            BootError::DataDirOwned(owner) => owned_page(owner.as_ref()),
        }
    }
}

/// Reason for a child server startup failure.
#[derive(Debug, PartialEq, Eq)]
enum StartFailure {
    Exited,
    Failed,
    Owned,
}

/// Categorizes exit status into StartFailure variants.
fn classify_exit(status: Option<ExitStatus>) -> StartFailure {
    match status {
        Some(st) if st.code() == Some(EXIT_DATA_DIR_OWNED) => StartFailure::Owned,
        Some(_) => StartFailure::Exited,
        None => StartFailure::Failed,
    }
}

/// Strips Windows verbatim UNC and device prefixes (`\\?\` and `\\?\UNC\`) from path.
fn plain_path(path: &Path) -> PathBuf {
    let raw_str = path.to_string_lossy();
    if let Some(unc_suffix) = raw_str.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc_suffix}"));
    }
    if let Some(plain_suffix) = raw_str.strip_prefix(r"\\?\") {
        return PathBuf::from(plain_suffix);
    }
    path.to_path_buf()
}

/// Resolves bundled asset by looking under `resources/<name>` or `<name>`.
fn find_resource(resource_dir: &Path, name: &str) -> Option<PathBuf> {
    let subfolder_target = resource_dir.join("resources").join(name);
    if subfolder_target.exists() {
        return Some(plain_path(&subfolder_target));
    }
    let direct_target = resource_dir.join(name);
    if direct_target.exists() {
        return Some(plain_path(&direct_target));
    }
    None
}

fn saved_port(data_dir: Option<&Path>) -> Option<u16> {
    let target_dir = data_dir?;
    let content = std::fs::read_to_string(target_dir.join(PORT_FILE)).ok()?;
    let parsed_val = content.trim().parse::<u16>().ok()?;
    if parsed_val == 0 {
        None
    } else {
        Some(parsed_val)
    }
}

fn stable_port(data_dir: Option<&Path>) -> u16 {
    saved_port(data_dir).unwrap_or_else(fresh_port)
}

fn fresh_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|sock| sock.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(0)
}

fn remember_port(data_dir: Option<&Path>, url: &str) {
    let Some(dir) = data_dir else {
        return;
    };
    let Some(port) = announced_port(url) else {
        return;
    };
    if saved_port(Some(dir)) != Some(port) {
        let _ = std::fs::write(dir.join(PORT_FILE), port.to_string());
    }
}

fn announced_port(url: &str) -> Option<u16> {
    url.parse::<Url>().ok()?.port()
}

fn start_with_retry<T>(
    port: u16,
    fresh: impl FnOnce() -> u16,
    quitting: impl Fn() -> bool,
    mut spawn: impl FnMut(u16) -> Result<T, StartFailure>,
) -> Result<T, BootError> {
    match spawn(port) {
        Ok(res) => Ok(res),
        Err(StartFailure::Owned) => Err(BootError::DataDirOwned(None)),
        Err(StartFailure::Exited) if quitting() => Err(BootError::ServerFailed),
        Err(StartFailure::Exited) => {
            let alternative_port = fresh();
            spawn(alternative_port).map_err(|_| BootError::ServerFailed)
        }
        Err(StartFailure::Failed) => Err(BootError::ServerFailed),
    }
}

fn command<S: AsRef<OsStr>>(program: S) -> Command {
    #[allow(unused_mut)]
    let mut process_cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const FLAG_CREATE_NO_WINDOW: u32 = 0x0800_0000;
        process_cmd.creation_flags(FLAG_CREATE_NO_WINDOW);
    }
    process_cmd
}

#[cfg(windows)]
fn start_desktop_voice_session(app: &tauri::AppHandle) {
    let Some(local) = std::env::var_os("LOCALAPPDATA") else { return };
    let config = PathBuf::from(local).join("AncillaVoiceModels").join("model-volume.json");
    if !config.is_file() { return; }
    let Some(script) = app.path().resource_dir().ok()
        .and_then(|dir| find_resource(&dir, "local-voice/start-local-voice-models.ps1")) else { return };
    let Some(system) = std::env::var_os("SystemRoot") else { return };
    let shell = PathBuf::from(system).join(r"System32/WindowsPowerShell/v1.0/powershell.exe");
    let log = app.path().app_log_dir().ok()
        .and_then(|dir| OpenOptions::new().create(true).append(true).open(dir.join("voice-session.log")).ok());
    let result = command(shell)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File"])
        .arg(script).arg("-Config").arg(config)
        .arg("-DesktopProcessId").arg(std::process::id().to_string())
        .stdin(Stdio::null()).stdout(Stdio::null())
        .stderr(log.map(Stdio::from).unwrap_or_else(Stdio::null)).spawn();
    if let Err(error) = result { eprintln!("Could not start the local voice services: {error}"); }
}

fn node_runs(program: &Path) -> bool {
    command(program)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|st| st.success())
        .unwrap_or(false)
}

fn bundled_node(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(r_dir) = resource_dir {
        if let Some(found_node) = find_resource(r_dir, "node").filter(|p| p.is_file()) {
            return Some(found_node);
        }
    }
    let current_binary = std::env::current_exe().ok()?;
    let exe_parent = current_binary.parent()?;
    bundled_node_in(exe_parent)
}

fn bundled_node_in(dir: &Path) -> Option<PathBuf> {
    let filename = if cfg!(windows) { "node.exe" } else { "node" };
    let candidate = dir.join(filename);
    if candidate.is_file() {
        Some(plain_path(&candidate))
    } else {
        None
    }
}

fn find_node(resource_dir: &Path) -> Option<PathBuf> {
    if let Some(local_runtime) = bundled_node(Some(resource_dir)).filter(|node| node_runs(node)) {
        return Some(local_runtime);
    }

    #[allow(unused_mut)]
    let mut candidate_list = vec![PathBuf::from("node")];

    #[cfg(unix)]
    {
        if let Some(default_sh_node) = shell_probe("/bin/sh", &["-lc", "command -v node"]) {
            candidate_list.push(default_sh_node);
        }

        if let Ok(user_shell) = std::env::var("SHELL") {
            if user_shell != "/bin/sh" {
                let lookup_command = if user_shell.ends_with("csh") {
                    "which node"
                } else {
                    "command -v node"
                };
                if let Some(user_shell_node) = shell_probe(&user_shell, &["-li", "-c", lookup_command]) {
                    candidate_list.push(user_shell_node);
                }
            }
        }

        candidate_list.extend(well_known_nodes());
    }

    candidate_list.into_iter().find(|binary| node_runs(binary))
}

#[cfg(unix)]
fn shell_probe(shell: &str, args: &[&str]) -> Option<PathBuf> {
    let shell_path = shell.to_string();
    let command_args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let (tx_channel, rx_channel) = mpsc::channel();

    std::thread::spawn(move || {
        let exec_result = command(&shell_path).args(&command_args).output().ok();
        let _ = tx_channel.send(exec_result);
    });

    let probe_output = rx_channel.recv_timeout(Duration::from_secs(10)).ok()??;
    if !probe_output.status.success() {
        return None;
    }

    select_probe_path(&String::from_utf8_lossy(&probe_output.stdout))
}

#[cfg(unix)]
fn select_probe_path(output: &str) -> Option<PathBuf> {
    output
        .lines()
        .rev()
        .map(str::trim)
        .filter(|row| !row.is_empty())
        .map(PathBuf::from)
        .find(|loc| loc.is_absolute() && loc.is_file())
}

#[cfg(unix)]
fn well_known_nodes() -> Vec<PathBuf> {
    let Some(user_home_dir) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Vec::new();
    };
    well_known_nodes_in(&user_home_dir)
}

#[cfg(unix)]
fn well_known_nodes_in(home: &Path) -> Vec<PathBuf> {
    let mut standard_paths = vec![
        PathBuf::from("/opt/homebrew/bin/node"),
        PathBuf::from("/usr/local/bin/node"),
        PathBuf::from("/opt/local/bin/node"),
        home.join(".local/bin/node"),
        home.join(".volta/bin/node"),
        home.join(".asdf/shims/node"),
        home.join(".local/share/mise/shims/node"),
        home.join(".fnm/aliases/default/bin/node"),
    ];

    if let Some(nvm_active_binary) = latest_nvm_node(home) {
        standard_paths.push(nvm_active_binary);
    }

    standard_paths.into_iter().filter(|p| p.is_file()).collect()
}

#[cfg(unix)]
fn latest_nvm_node(home: &Path) -> Option<PathBuf> {
    let version_parent = home.join(".nvm/versions/node");
    let directory_iter = std::fs::read_dir(version_parent).ok()?;
    let mut detected_releases: Vec<(Vec<u64>, PathBuf)> = Vec::new();

    for dir_entry in directory_iter.flatten() {
        let folder_name = dir_entry.file_name().to_string_lossy().into_owned();
        let Some(semver_slice) = folder_name.strip_prefix('v') else {
            continue;
        };

        let parsed_segments: Option<Vec<u64>> = semver_slice
            .split('.')
            .map(|tok| tok.parse::<u64>().ok())
            .collect();

        let binary_path = dir_entry.path().join("bin/node");
        if let (Some(num_parts), true) = (parsed_segments, binary_path.is_file()) {
            detected_releases.push((num_parts, binary_path));
        }
    }

    detected_releases.sort_by(|entry_a, entry_b| entry_a.0.cmp(&entry_b.0));
    detected_releases.pop().map(|(_, target_node)| target_node)
}

#[cfg(unix)]
fn augmented_path(node: &Path, resource_dir: Option<&Path>) -> Option<OsString> {
    let home_dir = std::env::var_os("HOME").map(PathBuf::from);
    let mut prepend_dirs: Vec<PathBuf> = Vec::new();

    if node.is_absolute() && bundled_node(resource_dir).as_deref() != Some(node) {
        if let Some(node_parent) = node.parent() {
            prepend_dirs.push(node_parent.to_path_buf());
        }
    }

    let mut common_search_folders = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/opt/local/bin"),
    ];

    if let Some(user_home) = &home_dir {
        common_search_folders.push(user_home.join(".local/bin"));
        common_search_folders.push(user_home.join(".volta/bin"));
        common_search_folders.push(user_home.join(".asdf/shims"));
    }

    prepend_dirs.extend(common_search_folders.into_iter().filter(|d| d.is_dir()));
    if prepend_dirs.is_empty() {
        return None;
    }

    Some(prepend_to_path(&prepend_dirs, std::env::var_os("PATH")))
}

#[cfg(unix)]
fn prepend_to_path(prepend: &[PathBuf], current: Option<OsString>) -> OsString {
    let mut resulting_elements: Vec<OsString> = prepend.iter().map(|d| d.as_os_str().to_os_string()).collect();
    let existing_elements: Vec<PathBuf> = current
        .as_ref()
        .map(|raw| std::env::split_paths(raw).collect())
        .unwrap_or_default();

    resulting_elements.retain(|dir_os| !existing_elements.iter().any(|ex| ex.as_os_str() == dir_os));

    if let Some(base_path) = current {
        if !base_path.is_empty() {
            resulting_elements.push(base_path);
        }
    }

    let mut assembled_path = OsString::new();
    for (idx, seg) in resulting_elements.iter().enumerate() {
        if idx > 0 {
            assembled_path.push(":");
        }
        assembled_path.push(seg);
    }
    assembled_path
}

fn wait_for_url(child: &mut Child) -> Option<String> {
    let child_stdout = child.stdout.take()?;
    let (tx_line, rx_line) = mpsc::channel();

    std::thread::spawn(move || {
        let mut line_reader = BufReader::new(child_stdout);
        let mut text_buffer = String::new();
        if line_reader.read_line(&mut text_buffer).is_ok() {
            let _ = tx_line.send(text_buffer);
        }
    });

    let first_line = rx_line.recv_timeout(READY_LINE_DEADLINE).ok()?;
    parse_listening_url(&first_line)
}

fn parse_listening_url(line: &str) -> Option<String> {
    let listening_prefix = "ancilla-server listening on ";
    let remainder = line.strip_prefix(listening_prefix)?.trim();
    if remainder.starts_with("http://") {
        Some(remainder.to_string())
    } else {
        None
    }
}

/// The server's arguments, the watchdog flag last.
#[cfg(test)]
fn server_args(server: &Path, port: u16, frontend: Option<&Path>, data: Option<&Path>) -> Vec<OsString> {
    server_args_secured(server, port, frontend, data, None, None, None)
}

/// The server's arguments with optional `--token` and `--master-key-fd` / `--master-key-file` placed before
/// `--data-dir <data> --close-on-stdin-eof` so `--data-dir <data> --close-on-stdin-eof` is always the final tail.
fn server_args_secured(
    server: &Path,
    port: u16,
    frontend: Option<&Path>,
    data: Option<&Path>,
    token: Option<&str>,
    master_key_fd: Option<i32>,
    master_key_file: Option<&Path>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![server.into(), "--port".into(), port.to_string().into()];
    if let Some(frontend) = frontend {
        args.push("--static".into());
        args.push(frontend.into());
    }
    if let Some(tok) = token {
        args.push("--token".into());
        args.push(tok.into());
    }
    if let Some(fd) = master_key_fd {
        args.push("--master-key-fd".into());
        args.push(fd.to_string().into());
    } else if let Some(mk_path) = master_key_file {
        args.push("--master-key-file".into());
        args.push(mk_path.into());
    }
    if let Some(data) = data {
        args.push("--data-dir".into());
        args.push(data.into());
    }
    args.push(STDIN_WATCHDOG_FLAG.into());
    args
}

/// The path of server.log in `dir`, after moving a file above `cap` aside as server.log.1 (replacing the previous
/// one). A move that fails leaves the log to grow; nothing is lost over a rotation that did not happen.
fn rotate_server_log(dir: &Path, cap: u64) -> PathBuf {
    let log = dir.join("server.log");
    if std::fs::metadata(&log).map(|meta| meta.len() > cap).unwrap_or(false) {
        let _ = std::fs::rename(&log, dir.join("server.log.1"));
    }
    log
}

fn spawn_server(
    app: &tauri::AppHandle,
    node: &Path,
    server: &Path,
    frontend: Option<&Path>,
    data: Option<&Path>,
    port: u16,
    token: &str,
    master_key: Option<&[u8; 32]>,
) -> Result<(Sidecar, String), StartFailure> {
    let mut server_process = command(node);

    #[cfg(unix)]
    if let Some(custom_path) = augmented_path(node, app.path().resource_dir().ok().as_deref()) {
        server_process.env("PATH", custom_path);
    }

    #[cfg(unix)]
    let unix_mk_pipe = master_key
        .and_then(activity::create_master_key_pipe)
        .filter(|pipe_file| {
            use std::os::unix::io::AsRawFd;
            pipe_file.as_raw_fd() >= 3
        });
    #[cfg(unix)]
    let mk_fd: Option<i32> = unix_mk_pipe.as_ref().map(|pipe_file| {
        use std::os::unix::io::AsRawFd;
        pipe_file.as_raw_fd()
    });
    #[cfg(unix)]
    if let Some(pipe_fd) = mk_fd {
        use std::os::unix::process::CommandExt;
        extern "C" {
            fn dup(oldfd: std::ffi::c_int) -> std::ffi::c_int;
            fn dup2(oldfd: std::ffi::c_int, newfd: std::ffi::c_int) -> std::ffi::c_int;
            fn close(fd: std::ffi::c_int) -> std::ffi::c_int;
        }
        unsafe {
            server_process.pre_exec(move || {
                // Clear FD_CLOEXEC in-place on `pipe_fd` without touching fd 3 (`Command::spawn` fail_pipe / other descriptors).
                let tmp_fd = dup(pipe_fd);
                if tmp_fd < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if dup2(tmp_fd, pipe_fd) < 0 {
                    let err = std::io::Error::last_os_error();
                    let _ = close(tmp_fd);
                    return Err(err);
                }
                let _ = close(tmp_fd);
                Ok(())
            });
        }
    }
    #[cfg(not(unix))]
    let mk_fd: Option<i32> = None;

    let handoff_file = if mk_fd.is_none() {
        master_key.and_then(|mk| activity::write_one_time_master_key_file(data, mk))
    } else {
        None
    };
    server_process.env("ANCILLA_SERVER_TOKEN", token);
    server_process.args(server_args_secured(
        server,
        port,
        frontend,
        data,
        None,
        mk_fd,
        handoff_file.as_deref(),
    ));

    let log_file_handle = app
        .path()
        .app_log_dir()
        .ok()
        .map(|d| plain_path(&d))
        .and_then(|d| std::fs::create_dir_all(&d).ok().map(|_| rotate_server_log(&d, SERVER_LOG_CAP)))
        .and_then(|log_path| OpenOptions::new().create(true).append(true).open(log_path).ok());

    server_process
        .stdout(Stdio::piped())
        .stderr(log_file_handle.map(Stdio::from).unwrap_or_else(Stdio::null));

    let mut sidecar_instance = match Sidecar::spawn(&mut server_process) {
        Ok(sc) => sc,
        Err(_) => {
            #[cfg(unix)]
            drop(unix_mk_pipe);
            if let Some(path) = &handoff_file {
                activity::wipe_and_remove_master_key_file(path);
            }
            return Err(StartFailure::Failed);
        }
    };
    #[cfg(unix)]
    drop(unix_mk_pipe);

    if let Some(announced_address) = wait_for_url(&mut sidecar_instance.child) {
        if let Some(path) = &handoff_file {
            activity::wipe_and_remove_master_key_file(path);
        }
        return Ok((sidecar_instance, announced_address));
    }

    if let Some(path) = &handoff_file {
        activity::wipe_and_remove_master_key_file(path);
    }

    let mut termination_status = None;
    for _ in 0..20 {
        if let Ok(Some(finished_status)) = sidecar_instance.child.try_wait() {
            termination_status = Some(finished_status);
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    let failure_kind = classify_exit(termination_status);
    sidecar_instance.kill_and_wait();
    Err(failure_kind)
}

fn boot_server(app: &tauri::AppHandle) -> Result<String, BootError> {
    let app_resource_directory = app.path().resource_dir().map_err(|_| BootError::ServerMissing)?;
    let node_executable = find_node(&app_resource_directory).ok_or(BootError::NodeMissing)?;
    let server_bundle = find_resource(&app_resource_directory, "server.cjs").ok_or(BootError::ServerMissing)?;
    let static_frontend = find_resource(&app_resource_directory, "frontend");

    let persistent_data_dir = app
        .path()
        .app_data_dir()
        .ok()
        .filter(|dir| std::fs::create_dir_all(dir).is_ok())
        .map(|dir| plain_path(&dir));

    let boot_token = activity::generate_hex_secret(32);
    let master_key = activity::load_or_create_master_key(persistent_data_dir.as_deref());
    let quit_coordinator = app.state::<Quit>();
    let resident_state = app.state::<ResidentState>();

    let start_result = start_with_retry(
        stable_port(persistent_data_dir.as_deref()),
        fresh_port,
        || quit_coordinator.phase() != QuitPhase::Idle,
        |candidate_port| {
            spawn_server(
                app,
                &node_executable,
                &server_bundle,
                static_frontend.as_deref(),
                persistent_data_dir.as_deref(),
                candidate_port,
                &boot_token,
                master_key.as_ref(),
            )
        },
    );

    let (active_sidecar, active_url) = match start_result {
        Ok(started) => started,
        Err(BootError::DataDirOwned(_)) => {
            let owner = persistent_data_dir.as_deref().and_then(read_owner_record);
            if let Some(attached_url) = owner.as_ref().and_then(OwnerRecord::resident_attach_url) {
                resident_state.reattached_external.store(true, Ordering::SeqCst);
                *locked(&resident_state.authenticated_url) = Some(attached_url.clone());
                return Ok(attached_url);
            }
            return Err(BootError::DataDirOwned(owner));
        }
        Err(other_err) => return Err(other_err),
    };

    remember_port(persistent_data_dir.as_deref(), &active_url);
    let child_state = app.state::<ServerChild>();

    if let Some(orphaned_sidecar) = quit_coordinator.admit(active_sidecar, |sc| *locked(&child_state.0) = Some(sc)) {
        orphaned_sidecar.kill_and_wait();
        return Err(BootError::ServerFailed);
    }

    app.resources_table().add(ServerGuard(child_state.0.clone()));
    let authenticated_url = append_token_query(&active_url, &boot_token);
    *locked(&resident_state.authenticated_url) = Some(authenticated_url.clone());
    Ok(authenticated_url)
}

#[cfg(target_os = "linux")]
fn attach_linux_media_permissions(window: &tauri::WebviewWindow, app: &tauri::AppHandle) {
    let app_clone = app.clone();
    let _ = window.with_webview(move |webview_handle| {
        use glib::prelude::Cast;
        use webkit2gtk::{
            PermissionRequestExt, SettingsExt, UserMediaPermissionRequest,
            UserMediaPermissionRequestExt, WebViewExt,
        };
        let webview_inner = webview_handle.inner();
        if let Some(engine_settings) = webview_inner.settings() {
            engine_settings.set_enable_media_stream(true);
        }
        webview_inner.connect_permission_request(move |wv_ref, permission_req| {
            let Some(user_media_req) = permission_req.downcast_ref::<UserMediaPermissionRequest>() else {
                return false;
            };
            let is_localhost_uri = wv_ref
                .uri()
                .and_then(|u_str| Url::parse(u_str.as_str()).ok())
                .map(|parsed_u| {
                    matches!(parsed_u.scheme(), "http" | "https")
                        && matches!(parsed_u.host_str(), Some("127.0.0.1") | Some("localhost"))
                })
                .unwrap_or(false);
            let allow_video = app_clone
                .try_state::<ResidentState>()
                .map(|st| st.linux_camera_consent.load(Ordering::SeqCst))
                .unwrap_or(false);
            let audio_ok = user_media_req.is_for_audio_device() && (!user_media_req.is_for_video_device() || allow_video);
            let video_ok = allow_video && user_media_req.is_for_video_device();
            if is_localhost_uri && (audio_ok || video_ok) {
                permission_req.allow();
            } else {
                permission_req.deny();
            }
            true
        });
    });
}

fn build_main_window(app: &tauri::AppHandle, initial_url: Url) -> tauri::Result<tauri::WebviewWindow> {
    let mut window_config = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(initial_url))
        .title("Ancilla")
        .inner_size(1280.0, 820.0)
        .min_inner_size(880.0, 560.0)
        .disable_drag_drop_handler()
        .on_new_window(|nav_url, _win_features| {
            if is_external_link(&nav_url) {
                let _ = tauri_plugin_opener::open_url(nav_url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_navigation(|dest_url| {
            if is_external_link(dest_url) {
                let _ = tauri_plugin_opener::open_url(dest_url.as_str(), None::<&str>);
                return false;
            }
            true
        });

    if CUSTOM_FRAME {
        window_config = window_config.decorations(false).initialization_script(FRAME_SCRIPT);
    }

    #[cfg(target_os = "linux")]
    {
        window_config = window_config.initialization_script(format!(
            "window.__ANCILLA_LINUX_INSTALL__ = '{}';",
            linux_desktop::installation_kind()
        ));
    }

    #[cfg(target_os = "macos")]
    {
        window_config = window_config
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(20.0, 20.0))
            .initialization_script(OVERLAY_SCRIPT);
    }

    let win = window_config.build()?;
    #[cfg(target_os = "linux")]
    {
        attach_linux_media_permissions(&win, app);
        linux_page::keep_alive(&win, app);
    }
    Ok(win)
}

fn show_or_recreate_main_window(app: &tauri::AppHandle) {
    if let Some(resident) = app.try_state::<ResidentState>() {
        resident.bump_hidden_seq();
        resident.clear_suppress_last_window_exit();
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let target_url = app
        .try_state::<ResidentState>()
        .and_then(|st| locked(&st.authenticated_url).clone())
        .unwrap_or_else(splash_page_url);
    if let Ok(parsed) = target_url.parse::<Url>() {
        if let Ok(win) = build_main_window(app, parsed) {
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

fn hud_url_from_authenticated(auth_url: &str) -> Option<Url> {
    let mut parsed = auth_url.parse::<Url>().ok()?;
    parsed.set_fragment(Some("/hud"));
    Some(parsed)
}

fn toggle_companion_hud_window(app: &tauri::AppHandle) -> Result<bool, String> {
    if let Some(existing) = app.get_webview_window("companion-hud") {
        let visible = existing.is_visible().unwrap_or(false);
        if visible {
            let _ = existing.hide();
            return Ok(false);
        }
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(true);
    }
    let auth_url = app
        .try_state::<ResidentState>()
        .and_then(|st| locked(&st.authenticated_url).clone())
        .ok_or_else(|| "Ancilla server is still starting.".to_string())?;
    let hud_url = hud_url_from_authenticated(&auth_url).ok_or_else(|| "Invalid HUD URL.".to_string())?;
    let mut builder = WebviewWindowBuilder::new(app, "companion-hud", WebviewUrl::External(hud_url))
        .title("Ancilla Companion")
        .inner_size(400.0, 500.0)
        .min_inner_size(340.0, 400.0)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(true)
        .disable_drag_drop_handler()
        .on_new_window(|nav_url, _| {
            if is_external_link(&nav_url) {
                let _ = tauri_plugin_opener::open_url(nav_url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_navigation(|dest_url| {
            if is_external_link(dest_url) {
                let _ = tauri_plugin_opener::open_url(dest_url.as_str(), None::<&str>);
                return false;
            }
            true
        });
    if CUSTOM_FRAME {
        builder = builder.initialization_script(FRAME_SCRIPT);
    }
    let win = builder.build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    {
        attach_linux_media_permissions(&win, app);
        linux_page::keep_alive(&win, app);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = &win;
    Ok(true)
}

#[tauri::command]
fn toggle_companion_hud(app: tauri::AppHandle) -> Result<bool, String> {
    toggle_companion_hud_window(&app)
}

#[tauri::command]
fn open_main_workspace(app: tauri::AppHandle) {
    show_or_recreate_main_window(&app);
}

#[tauri::command]
fn set_voice_call_active(app: tauri::AppHandle, active: bool) {
    if let Some(resident) = app.try_state::<ResidentState>() {
        resident.voice_call_active.store(active, Ordering::SeqCst);
    }
}

/// The page's half of a close request. While the page listens for it, Tauri leaves the decision to the page, which
/// destroys the window unless it declines: for a close that only hides the window it has to, or the app quits.
#[tauri::command]
fn close_hides_window(window: tauri::Window, resident: tauri::State<ResidentState>, quit: tauri::State<Quit>) -> bool {
    resident.close_hides(window.label(), &quit)
}

/// The page has downloaded an update, which the close that quits installs. A torn-down webview would lose it.
#[tauri::command]
fn keep_window_for_update(window: tauri::Window, resident: tauri::State<ResidentState>) {
    if window.label() == "main" {
        resident.update_downloaded.store(true, Ordering::SeqCst);
    }
}

#[tauri::command]
fn set_linux_camera_consent(app: tauri::AppHandle, enabled: bool) {
    if let Some(resident) = app.try_state::<ResidentState>() {
        resident.linux_camera_consent.store(enabled, Ordering::SeqCst);
    }
}

fn install_tray_icon(app: &tauri::App) {
    #[cfg(target_os = "linux")]
    {
        if !linux_desktop::session_bus_likely() || !activity::linux_tray_watcher_available() {
            return;
        }
    }

    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let Ok(open_item) = MenuItemBuilder::with_id("tray-open", "Open Ancilla").build(app) else {
        return;
    };
    let Ok(hud_item) = MenuItemBuilder::with_id("tray-hud", "Summon Companion HUD").build(app) else {
        return;
    };
    let Ok(quit_item) = MenuItemBuilder::with_id("tray-quit", "Quit Ancilla").build(app) else {
        return;
    };
    let Ok(tray_menu) = MenuBuilder::new(app)
        .item(&open_item)
        .item(&hud_item)
        .separator()
        .item(&quit_item)
        .build()
    else {
        return;
    };

    let tray_built = TrayIconBuilder::with_id("ancilla-tray")
        .icon(tauri::image::Image::new(&TRAY_ICON_RGBA, 16, 16))
        .tooltip("Ancilla")
        .menu(&tray_menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().0.as_str() {
            "tray-open" => show_or_recreate_main_window(app_handle),
            "tray-hud" => {
                let _ = toggle_companion_hud_window(app_handle);
            }
            "tray-quit" => {
                let quit_ctrl = app_handle.state::<Quit>();
                quit_ctrl.allow_destroy();
                if let Some(hud) = app_handle.get_webview_window("companion-hud") {
                    let _ = hud.close();
                }
                match app_handle.get_webview_window("main") {
                    Some(main_win) => {
                        let _ = main_win.close();
                    }
                    None => {
                        if !begin_graceful_quit(app_handle) {
                            app_handle.exit(0);
                        }
                    }
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_or_recreate_main_window(tray.app_handle());
            }
        })
        .build(app);

    if tray_built.is_ok() {
        app.state::<ResidentState>().set_tray_ready(true);
    }
}

#[cfg(target_os = "macos")]
fn install_zoom_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};

    let item_zoom_in = MenuItemBuilder::with_id("zoom-in", "Zoom In")
        .accelerator("CmdOrCtrl+=")
        .build(app)?;
    let item_zoom_out = MenuItemBuilder::with_id("zoom-out", "Zoom Out")
        .accelerator("CmdOrCtrl+-")
        .build(app)?;
    let item_zoom_reset = MenuItemBuilder::with_id("zoom-reset", "Actual Size")
        .accelerator("CmdOrCtrl+0")
        .build(app)?;
    let item_hud = MenuItemBuilder::with_id("summon-hud", "Summon Companion HUD")
        .accelerator("CmdOrCtrl+Shift+Space")
        .build(app)?;

    let item_quit = MenuItemBuilder::with_id("quit", "Quit Ancilla")
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;

    let app_submenu = SubmenuBuilder::new(app, "Ancilla")
        .about(None)
        .separator()
        .item(&item_hud)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&item_quit)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let view_submenu = SubmenuBuilder::new(app, "View")
        .item(&item_zoom_in)
        .item(&item_zoom_out)
        .item(&item_zoom_reset)
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .separator()
        .close_window()
        .build()?;

    let macos_menu = MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&view_submenu)
        .item(&window_submenu)
        .build()?;

    app.set_menu(macos_menu)?;

    app.on_menu_event(|app_handle, menu_event| {
        let zoom_action = match menu_event.id().0.as_str() {
            "zoom-in" => "in",
            "zoom-out" => "out",
            "zoom-reset" => "reset",
            "summon-hud" => {
                let _ = toggle_companion_hud_window(app_handle);
                return;
            }
            "quit" => {
                app_handle.state::<Quit>().allow_destroy();
                if let Some(hud) = app_handle.get_webview_window("companion-hud") {
                    let _ = hud.close();
                }
                match app_handle.get_webview_window("main") {
                    Some(main_win) => {
                        let _ = main_win.close();
                    }
                    None => {
                        if !begin_graceful_quit(app_handle) {
                            app_handle.exit(0);
                        }
                    }
                }
                return;
            }
            _ => return,
        };
        let _ = app_handle.emit("ancilla://zoom", zoom_action);
    });

    Ok(())
}

#[cfg(windows)]
fn install_windows_global_hud_hotkey(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        #[repr(C)]
        struct Point {
            x: i32,
            y: i32,
        }
        #[repr(C)]
        struct Msg {
            hwnd: isize,
            message: u32,
            w_param: usize,
            l_param: isize,
            time: u32,
            pt: Point,
        }
        #[link(name = "user32")]
        extern "system" {
            fn RegisterHotKey(hwnd: isize, id: i32, fs_modifiers: u32, vk: u32) -> i32;
            fn GetMessageW(lp_msg: *mut Msg, hwnd: isize, min: u32, max: u32) -> i32;
        }
        const MOD_ALT: u32 = 0x0001;
        const MOD_SHIFT: u32 = 0x0004;
        const MOD_NOREPEAT: u32 = 0x4000;
        const VK_SPACE: u32 = 0x20;
        const WM_HOTKEY: u32 = 0x0312;
        unsafe {
            let ok_primary = RegisterHotKey(0, 1, MOD_ALT | MOD_NOREPEAT, VK_SPACE) != 0;
            let ok_fallback = RegisterHotKey(0, 2, MOD_ALT | MOD_SHIFT | MOD_NOREPEAT, VK_SPACE) != 0;
            if !ok_primary && !ok_fallback {
                return;
            }
            let mut msg: Msg = std::mem::zeroed();
            while GetMessageW(&mut msg, 0, 0, 0) > 0 {
                if msg.message == WM_HOTKEY {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        let _ = toggle_companion_hud_window(&handle);
                    });
                }
            }
        }
    });
}

fn is_external_link(url: &Url) -> bool {
    match url.scheme() {
        "mailto" => true,
        "http" | "https" => {
            let host_str = url.host_str().unwrap_or_default();
            !matches!(host_str, "127.0.0.1" | "localhost" | "[::1]" | "ipc.localhost" | "tauri.localhost" | "ancilla.localhost")
        }
        _ => false,
    }
}

fn main() {
    let context = tauri::generate_context!();

    // A second launch ends here once the running copy has taken it (single_instance.rs).
    #[cfg(target_os = "linux")]
    if linux_desktop::session_bus_likely() && single_instance::hand_over(&context.config().identifier) {
        return;
    }

    let mut app_builder = tauri::Builder::default();

    #[cfg(not(target_os = "linux"))]
    {
        app_builder = app_builder.plugin(single_instance_plugin());
    }

    #[cfg(target_os = "linux")]
    {
        if linux_desktop::session_bus_likely() {
            app_builder = app_builder.plugin(single_instance_plugin());
        }
    }

    #[cfg(target_os = "linux")]
    {
        if linux_desktop::installation_kind() == "appimage" {
            app_builder = app_builder.plugin(tauri_plugin_updater::Builder::new().build());
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        app_builder = app_builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    #[cfg(target_os = "linux")]
    {
        app_builder = app_builder.invoke_handler(tauri::generate_handler![
            linux_desktop::linux_installation_status,
            linux_desktop::install_linux_launcher,
            linux_desktop::relaunch_installed_linux,
            toggle_companion_hud,
            open_main_workspace,
            set_voice_call_active,
            set_linux_camera_consent,
            close_hides_window,
            keep_window_for_update,
            activity::desktop_activity_snapshot,
            activity::capture_active_window_context,
        ]);
    }

    #[cfg(not(target_os = "linux"))]
    {
        app_builder = app_builder.invoke_handler(tauri::generate_handler![
            toggle_companion_hud,
            open_main_workspace,
            set_voice_call_active,
            set_linux_camera_consent,
            close_hides_window,
            keep_window_for_update,
            activity::desktop_activity_snapshot,
            activity::capture_active_window_context,
        ]);
    }

    app_builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(ServerChild(Arc::new(Mutex::new(None))))
        .manage(Quit::default())
        .manage(ResidentState::default())
        .manage(ErrorPage::default())
        .register_uri_scheme_protocol(PAGE_SCHEME, |context, request| {
            let page_state = context.app_handle().state::<ErrorPage>();
            let custom_error_page = locked(&page_state.0).clone();
            page_response(request.uri().path(), custom_error_page)
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            install_zoom_menu(app)?;

            install_tray_icon(app);

            #[cfg(windows)]
            install_windows_global_hud_hotkey(app.handle().clone());

            let splash_address = splash_page_url().parse()?;
            let primary_window = build_main_window(app.handle(), splash_address)?;
            app.state::<ResidentState>().window_made.store(true, Ordering::SeqCst);

            let async_app_handle = app.handle().clone();
            std::thread::spawn(move || {
                let destination_target = match boot_server(&async_app_handle) {
                    Ok(announced_url) => {
                        #[cfg(windows)]
                        start_desktop_voice_session(&async_app_handle);
                        announced_url
                    }
                    Err(startup_error) => {
                        if CUSTOM_FRAME {
                            let _ = primary_window.set_decorations(true);
                        }
                        let error_page_store = async_app_handle.state::<ErrorPage>();
                        *locked(&error_page_store.0) = Some(startup_error.page());
                        error_page_url()
                    }
                };

                if let Ok(parsed_target_url) = destination_target.parse::<Url>() {
                    let _ = primary_window.navigate(parsed_target_url);
                }
            });

            Ok(())
        })
        .on_window_event(|win_handle, win_event| {
            let app_handle = win_handle.app_handle();
            let quit = app_handle.state::<Quit>();
            let resident = app_handle.state::<ResidentState>();

            if win_handle.label() == "companion-hud" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = win_event {
                    if resident.close_hides(win_handle.label(), &quit) {
                        api.prevent_close();
                        let _ = win_handle.hide();
                    }
                }
                return;
            }

            if win_handle.label() == "main" {
                match win_event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        if resident.should_hide_main_to_tray(&quit) {
                            quit.close_asked(false);
                            api.prevent_close();
                            let _ = win_handle.hide();
                            let seq = resident.bump_hidden_seq();
                            let timer_app = app_handle.clone();
                            std::thread::spawn(move || {
                                std::thread::sleep(activity::IDLE_WEBVIEW_TEARDOWN_DELAY);
                                let main_thread_app = timer_app.clone();
                                let _ = timer_app.run_on_main_thread(move || {
                                    let Some(res_state) = main_thread_app.try_state::<ResidentState>() else {
                                        return;
                                    };
                                    let Some(quit_state) = main_thread_app.try_state::<Quit>() else {
                                        return;
                                    };
                                    if quit_state.phase() != QuitPhase::Idle || quit_state.allows_destroy() {
                                        return;
                                    }
                                    if res_state.current_hidden_seq() != seq || res_state.keeps_hidden_webview() {
                                        return;
                                    }
                                    if let Some(main_win) = main_thread_app.get_webview_window("main") {
                                        if !main_win.is_visible().unwrap_or(true) {
                                            res_state.mark_webview_teardown();
                                            let _ = main_win.destroy();
                                        }
                                    }
                                });
                            });
                        } else {
                            quit.close_asked(true);
                            end_server_input(&app_handle.state::<ServerChild>().0);
                        }
                    }
                    tauri::WindowEvent::Destroyed => {
                        if resident.take_webview_teardown() && !quit.allows_destroy() {
                            let has_other_window = app_handle.get_webview_window("companion-hud").is_some()
                                || app_handle.webview_windows().keys().any(|k| k != "main");
                            if !has_other_window {
                                resident.mark_suppress_last_window_exit();
                                let cleanup_app = app_handle.clone();
                                std::thread::spawn(move || {
                                    std::thread::sleep(Duration::from_millis(50));
                                    let inner_app = cleanup_app.clone();
                                    let _ = cleanup_app.run_on_main_thread(move || {
                                        if let Some(res_state) = inner_app.try_state::<ResidentState>() {
                                            res_state.clear_suppress_last_window_exit();
                                        }
                                    });
                                });
                            }
                            return;
                        }
                        begin_graceful_quit(app_handle);
                    }
                    _ => {}
                }
            }
        })
        .build(context)
        .expect("Ancilla failed to start")
        .run(|app_ref, app_event| match app_event {
            tauri::RunEvent::ExitRequested { code, api, .. } => {
                let resident_state = app_ref.state::<ResidentState>();
                let quit_controller = app_ref.state::<Quit>();
                if code.is_none() && !quit_controller.allows_destroy() && resident_state.take_suppress_last_window_exit() {
                    api.prevent_exit();
                    return;
                }
                quit_controller.allow_destroy();
                if code.is_some_and(|c| c != 0) {
                    quit_controller.exit_at_once();
                }
                if quit_controller.exits_at_once() {
                    return;
                }
                if let Some(hud) = app_ref.get_webview_window("companion-hud") {
                    let _ = hud.close();
                }
                match quit_controller.phase() {
                    QuitPhase::Stopped => {}
                    QuitPhase::Stopping => api.prevent_exit(),
                    QuitPhase::Idle => match app_ref.get_webview_window("main") {
                        Some(open_window) => {
                            api.prevent_exit();
                            let _ = open_window.close();
                        }
                        None => {
                            if begin_graceful_quit(app_ref) {
                                api.prevent_exit();
                            }
                        }
                    },
                }
            }
            tauri::RunEvent::Exit => {
                let exit_quit_controller = app_ref.state::<Quit>();
                let server_slot = app_ref.state::<ServerChild>().0.clone();
                match exit_quit_controller.at_exit(|| locked(&server_slot).take()) {
                    AtExit::Stop(closing_sidecar) => {
                        let _ = closing_sidecar.stop_gracefully(SIDECAR_STOP_GRACE);
                        exit_quit_controller.finish();
                    }
                    AtExit::Kill(immediate_sidecar) => immediate_sidecar.kill_and_wait(),
                    AtExit::Nothing => {}
                }

                // The plugins' Exit handlers have run, so the single-instance name is given up: a launch that reaches
                // this copy after the read below finds that out and starts by itself (single_instance.rs).
                if let Some(mut relaunch_proc) = exit_quit_controller.take_relaunch() {
                    if let Err(relaunch_err) = relaunch_proc.spawn() {
                        eprintln!("Ancilla could not reopen: {relaunch_err}");
                    }
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::{
        bundled_node, bundled_node_in, classify_exit, during_close, error_page_url, find_resource, fresh_port, owned_page, page_response,
        parse_listening_url, plain_path, read_owner_record, remember_port, rotate_server_log, server_args, splash_page_url,
        stable_port, start_with_retry, AtExit, Began, BootError, OwnerRecord, Quit, QuitPhase, ResidentState, Sidecar,
        StartFailure, StopOutcome, ERROR_PATH, OWNER_FILE, PORT_FILE, READY_LINE_DEADLINE, SIDECAR_STOP_GRACE, SPLASH_PAGE,
        SPLASH_PATH, STDIN_WATCHDOG_FLAG, TRAY_ICON_RGBA, end_server_input,
    };
    #[cfg(unix)]
    use super::{latest_nvm_node, prepend_to_path, select_probe_path, well_known_nodes_in};
    use std::ffi::OsString;
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process::{Command, ExitStatus, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    /// A fresh empty folder for one test, removed when the guard drops.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ancilla-{name}-{}-{}", std::process::id(), NEXT_DIR.fetch_add(1, Ordering::Relaxed)));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    fn exit_status(code: i32) -> ExitStatus {
        use std::os::unix::process::ExitStatusExt;
        ExitStatus::from_raw(code << 8)
    }

    #[cfg(windows)]
    fn exit_status(code: i32) -> ExitStatus {
        use std::os::windows::process::ExitStatusExt;
        ExitStatus::from_raw(code as u32)
    }

    #[test]
    fn sends_only_outside_links_to_the_browser() {
        let external_check = |link_target: &str| super::is_external_link(&link_target.parse::<tauri::Url>().unwrap());
        assert!(external_check("https://github.com/aleff-ferreira/ancilla/pull/90"));
        assert!(external_check("mailto:hi@example.com"));
        assert!(!external_check("http://127.0.0.1:52314/threads/abc"));
        assert!(!external_check("http://localhost:5173/"));
        assert!(!external_check("http://ipc.localhost/plugin"));
        assert!(!external_check("tauri://localhost/"));
        assert!(!external_check("data:text/html,hi"));
        assert!(!external_check("ancilla://localhost/error"));
        assert!(!external_check("http://ancilla.localhost/error"));
        assert!(!external_check(&error_page_url()));
        assert!(!external_check(&splash_page_url()));
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(plain_path(Path::new(r"\\?\D:\apps\ancilla\server.cjs")), PathBuf::from(r"D:\apps\ancilla\server.cjs"));
        assert_eq!(plain_path(Path::new(r"\\?\UNC\host\share\x")), PathBuf::from(r"\\host\share\x"));
        assert_eq!(plain_path(Path::new("/usr/lib/ancilla")), PathBuf::from("/usr/lib/ancilla"));
    }

    #[test]
    fn parses_only_the_ready_line() {
        assert_eq!(
            parse_listening_url("ancilla-server listening on http://127.0.0.1:52314\n"),
            Some("http://127.0.0.1:52314".to_string())
        );
        assert_eq!(parse_listening_url("ancilla-server: another Ancilla (pid 4, started now, http://127.0.0.1:52314) owns the data folder\n"), None);
        assert_eq!(parse_listening_url("noise http://127.0.0.1:1"), None);
        assert_eq!(parse_listening_url("ancilla-server listening on nowhere"), None);
        assert_eq!(parse_listening_url(""), None);
    }

    #[test]
    fn inline_pages_are_valid_urls() {
        for url in [splash_page_url(), error_page_url()] {
            assert!(url.parse::<tauri::Url>().is_ok(), "{url}");
            assert!(url.parse::<tauri::http::Uri>().is_ok(), "{url}");
            assert!(!url.starts_with("data:"), "{url}");
        }
        assert!(SPLASH_PAGE.starts_with("<!doctype html>"));
        let splash = page_response(SPLASH_PATH, None);
        assert_eq!(splash.status(), 200);
        assert_eq!(splash.body().as_slice(), SPLASH_PAGE.as_bytes());
        let owner = OwnerRecord { host: Some("127.0.0.1".into()), port: Some(52314), platform: Some(super::NODE_PLATFORM.into()), ..OwnerRecord::default() };
        for error in [BootError::NodeMissing, BootError::ServerMissing, BootError::ServerFailed, BootError::DataDirOwned(None), BootError::DataDirOwned(Some(owner))] {
            let page = error.page();
            assert!(page.starts_with("<!doctype html>") && page.contains("<title>Ancilla</title>"), "{page}");
            let response = page_response(ERROR_PATH, Some(page.clone()));
            assert_eq!(response.status(), 200);
            assert_eq!(response.headers().get("content-type").and_then(|value| value.to_str().ok()), Some("text/html; charset=utf-8"));
            assert_eq!(response.body().as_slice(), page.as_bytes());
        }
        for (path, error_page) in [(ERROR_PATH, None), ("/elsewhere", Some(SPLASH_PAGE.to_string())), ("/", None)] {
            let missing = page_response(path, error_page);
            assert_eq!(missing.status(), 404, "{path}");
            assert!(missing.body().is_empty());
        }
        assert!(!owned_page(None).contains("href"));
        let linked = owned_page(Some(&OwnerRecord { host: Some("127.0.0.1".into()), port: Some(52314), ..OwnerRecord::default() }));
        assert!(linked.contains("href=\"http://127.0.0.1:52314/\""), "{linked}");
        assert!(!linked.contains(OWNER_FILE));
        let foreign = owned_page(Some(&OwnerRecord { platform: Some("plan9".into()), ..OwnerRecord::default() }));
        assert!(foreign.contains(OWNER_FILE) && !foreign.contains("href"), "{foreign}");
    }

    #[test]
    fn reads_the_owner_record() {
        let dir = TempDir::new("owner");
        assert!(read_owner_record(dir.path()).is_none());
        std::fs::write(
            dir.path().join(OWNER_FILE),
            "{\"format\":1,\"instanceId\":\"2c0d2a6e-7f6e-4f0c-9d4b-1d1c0b1a2e3f\",\"pid\":12345,\"host\":\"127.0.0.1\",\"port\":3127,\"startedAt\":\"2026-10-14T20:00:00.000Z\",\"closingAt\":null,\"ancillaVersion\":\"0.21.0\",\"platform\":\"win32\"}\n",
        )
        .unwrap();
        let record = read_owner_record(dir.path()).unwrap();
        assert_eq!(record.pid, Some(12345));
        assert_eq!(record.port, Some(3127));
        assert_eq!(record.closing_at, None);
        assert_eq!(record.platform.as_deref(), Some("win32"));
        assert_eq!(record.url().as_deref(), Some("http://127.0.0.1:3127/"));
        std::fs::write(dir.path().join(OWNER_FILE), "{\"format\":1,\"pid\":7,\"port\":null,\"extra\":true}\n").unwrap();
        let partial = read_owner_record(dir.path()).unwrap();
        assert_eq!(partial.pid, Some(7));
        assert_eq!(partial.port, None);
        assert_eq!(partial.url(), None);
        std::fs::write(dir.path().join(OWNER_FILE), "{\"port\":3127,\"host\":\"0.0.0.0\"}").unwrap();
        assert_eq!(read_owner_record(dir.path()).unwrap().url().as_deref(), Some("http://127.0.0.1:3127/"));
        std::fs::write(dir.path().join(OWNER_FILE), "{\"port\":3127,\"host\":\"::1\"}").unwrap();
        assert_eq!(read_owner_record(dir.path()).unwrap().url().as_deref(), Some("http://[::1]:3127/"));
        std::fs::write(dir.path().join(OWNER_FILE), "{\"port\":3127,\"host\":\"a b<\"}").unwrap();
        assert_eq!(read_owner_record(dir.path()).unwrap().url(), None);
        std::fs::write(dir.path().join(OWNER_FILE), "{\"format\":1,\"pid\":").unwrap();
        assert!(read_owner_record(dir.path()).is_none());
    }

    #[test]
    fn maps_only_the_owned_exit_code() {
        assert_eq!(classify_exit(Some(exit_status(75))), StartFailure::Owned);
        assert_eq!(classify_exit(Some(exit_status(1))), StartFailure::Exited);
        assert_eq!(classify_exit(Some(exit_status(0))), StartFailure::Exited);
        assert_eq!(classify_exit(None), StartFailure::Failed);
    }

    #[test]
    fn finds_bundled_resources_under_their_relative_path() {
        let root = TempDir::new("res");
        std::fs::create_dir_all(root.path().join("resources")).unwrap();
        std::fs::write(root.path().join("resources").join("server.cjs"), "").unwrap();
        assert_eq!(find_resource(root.path(), "server.cjs"), Some(root.path().join("resources").join("server.cjs")));
        assert_eq!(find_resource(root.path(), "missing.cjs"), None);
    }

    #[test]
    fn finds_the_bundled_node_beside_the_executable() {
        let dir = TempDir::new("sidecar");
        assert_eq!(bundled_node_in(dir.path()), None);
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        std::fs::write(dir.path().join(name), "").unwrap();
        assert_eq!(bundled_node_in(dir.path()), Some(dir.path().join(name)));
    }

    #[test]
    fn finds_the_private_packaged_runtime_before_any_system_node() {
        let dir = TempDir::new("private-node");
        std::fs::create_dir_all(dir.path().join("resources")).unwrap();
        std::fs::write(dir.path().join("resources/node"), "").unwrap();
        assert_eq!(bundled_node(Some(dir.path())), Some(dir.path().join("resources/node")));
    }

    #[test]
    fn keeps_the_saved_server_port_even_while_it_is_busy() {
        let dir = TempDir::new("port");
        assert_ne!(stable_port(Some(dir.path())), 0);
        assert!(!dir.path().join(PORT_FILE).exists());
        let held = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let busy = held.local_addr().unwrap().port();
        std::fs::write(dir.path().join(PORT_FILE), busy.to_string()).unwrap();
        assert_eq!(stable_port(Some(dir.path())), busy, "a busy saved port is passed on: the server waits or exits");
        drop(held);
        assert_eq!(stable_port(Some(dir.path())), busy);
        assert_eq!(std::fs::read_to_string(dir.path().join(PORT_FILE)).unwrap(), busy.to_string());
        std::fs::write(dir.path().join(PORT_FILE), "0").unwrap();
        assert_ne!(stable_port(Some(dir.path())), 0, "a zero is no port");
        assert_ne!(stable_port(None), 0);
        assert_ne!(fresh_port(), 0);
    }

    #[test]
    fn remembers_only_an_announced_port() {
        let dir = TempDir::new("remember");
        remember_port(Some(dir.path()), "http://127.0.0.1:4200");
        assert_eq!(std::fs::read_to_string(dir.path().join(PORT_FILE)).unwrap(), "4200");
        std::fs::write(dir.path().join(PORT_FILE), "4200\n").unwrap();
        remember_port(Some(dir.path()), "http://127.0.0.1:4200");
        assert_eq!(std::fs::read_to_string(dir.path().join(PORT_FILE)).unwrap(), "4200\n");
        remember_port(Some(dir.path()), "not a url");
        assert_eq!(std::fs::read_to_string(dir.path().join(PORT_FILE)).unwrap(), "4200\n");
        remember_port(Some(dir.path()), "http://127.0.0.1:4300");
        assert_eq!(std::fs::read_to_string(dir.path().join(PORT_FILE)).unwrap(), "4300");
        remember_port(Some(&dir.path().join("absent")), "http://127.0.0.1:4300");
        remember_port(None, "http://127.0.0.1:4300");
    }

    #[test]
    fn a_refused_launch_never_retries_or_touches_the_port_file() {
        let dir = TempDir::new("refused");
        std::fs::write(dir.path().join(PORT_FILE), "4100").unwrap();
        let unchanged = || std::fs::read_to_string(dir.path().join(PORT_FILE)).unwrap() == "4100";

        let mut tried = Vec::new();
        let refused = start_with_retry(stable_port(Some(dir.path())), || panic!("a refused launch takes no fresh port"), || false, |port| {
            tried.push(port);
            Err::<u16, _>(StartFailure::Owned)
        });
        assert!(matches!(refused, Err(BootError::DataDirOwned(None))));
        assert_eq!(tried, vec![4100]);
        assert!(unchanged());

        let mut tried = Vec::new();
        let crashed = start_with_retry(stable_port(Some(dir.path())), || 4200, || false, |port| {
            tried.push(port);
            Err::<u16, _>(StartFailure::Exited)
        });
        assert!(matches!(crashed, Err(BootError::ServerFailed)));
        assert_eq!(tried, vec![4100, 4200]);
        assert!(unchanged());

        let mut tried = Vec::new();
        let hung = start_with_retry(stable_port(Some(dir.path())), || 4200, || false, |port| {
            tried.push(port);
            Err::<u16, _>(StartFailure::Failed)
        });
        assert!(matches!(hung, Err(BootError::ServerFailed)));
        assert_eq!(tried, vec![4100]);
        assert!(unchanged());
    }

    #[test]
    fn retries_on_a_fresh_port_only_when_the_server_exits_at_once() {
        let mut tried = Vec::new();
        let started = start_with_retry(4100, || 4200, || false, |port| {
            tried.push(port);
            if port == 4100 {
                Err(StartFailure::Exited)
            } else {
                Ok(port)
            }
        });
        assert_eq!(started.ok(), Some(4200));
        assert_eq!(tried, vec![4100, 4200]);

        let mut tried = Vec::new();
        let quitting = start_with_retry(4100, || panic!("no fresh port once a quit has begun"), || true, |port| {
            tried.push(port);
            Err::<u16, _>(StartFailure::Exited)
        });
        assert!(matches!(quitting, Err(BootError::ServerFailed)));
        assert_eq!(tried, vec![4100]);
    }

    #[test]
    fn server_arguments_carry_the_watchdog_flag_last() {
        let args = server_args(Path::new("/app/server.cjs"), 4100, Some(Path::new("/app/frontend")), Some(Path::new("/data")));
        let expected: Vec<OsString> = ["/app/server.cjs", "--port", "4100", "--static", "/app/frontend", "--data-dir", "/data", STDIN_WATCHDOG_FLAG]
            .into_iter()
            .map(OsString::from)
            .collect();
        assert_eq!(args, expected);
        let bare = server_args(Path::new("server.cjs"), 1, None, None);
        assert_eq!(bare.last().map(|arg| arg.as_os_str()), Some(std::ffi::OsStr::new("--close-on-stdin-eof")));
        assert_eq!(bare.len(), 4);

        let expected_tail: Vec<OsString> = ["--data-dir", "/data", STDIN_WATCHDOG_FLAG].into_iter().map(OsString::from).collect();

        let secured_fd = super::server_args_secured(
            Path::new("/app/server.cjs"),
            4100,
            Some(Path::new("/app/frontend")),
            Some(Path::new("/data")),
            Some("tok_hex"),
            Some(3),
            Some(Path::new("/data/.mk")),
        );
        assert_eq!(&secured_fd[secured_fd.len() - 3..], expected_tail.as_slice());
        assert!(secured_fd.contains(&OsString::from("--token")));
        assert!(secured_fd.contains(&OsString::from("--master-key-fd")));
        assert!(!secured_fd.contains(&OsString::from("--master-key-file")));

        let secured_file = super::server_args_secured(
            Path::new("/app/server.cjs"),
            4100,
            Some(Path::new("/app/frontend")),
            Some(Path::new("/data")),
            Some("tok_hex"),
            None,
            Some(Path::new("/data/.mk")),
        );
        assert_eq!(&secured_file[secured_file.len() - 3..], expected_tail.as_slice());
        assert!(secured_file.contains(&OsString::from("--master-key-file")));
    }

    #[test]
    fn resident_attach_and_hud_urls_preserve_authentication() {
        let dir = TempDir::new("resident-owner");
        let tok_file = dir.path().join("resident.token");
        std::fs::write(&tok_file, "secret123\n").unwrap();
        let rec = OwnerRecord {
            host: Some("127.0.0.1".into()),
            port: Some(3127),
            platform: Some(super::NODE_PLATFORM.into()),
            mode: Some("resident".into()),
            token_file: Some(tok_file.to_string_lossy().into_owned()),
            ..OwnerRecord::default()
        };
        assert_eq!(rec.resident_attach_url().as_deref(), Some("http://127.0.0.1:3127/?token=secret123"));
        let missing_tok_rec = OwnerRecord {
            token_file: Some(dir.path().join("missing.token").to_string_lossy().into_owned()),
            ..rec
        };
        assert_eq!(missing_tok_rec.resident_attach_url(), None);
        let hud = super::hud_url_from_authenticated("http://127.0.0.1:3127/?token=secret123").unwrap();
        assert_eq!(hud.as_str(), "http://127.0.0.1:3127/?token=secret123#/hud");

        let quit = Quit::default();
        assert!(!quit.allows_destroy());
        quit.allow_destroy();
        assert!(quit.allows_destroy());

        let resident = super::ResidentState::default();
        assert!(!resident.take_suppress_last_window_exit());
        resident.mark_suppress_last_window_exit();
        assert!(resident.take_suppress_last_window_exit());
        assert!(!resident.take_suppress_last_window_exit());
    }

    #[test]
    fn rotates_a_large_server_log_and_keeps_one() {
        let dir = TempDir::new("log");
        let big = vec![b'x'; 2048];
        std::fs::write(dir.path().join("server.log"), &big).unwrap();
        std::fs::write(dir.path().join("server.log.1"), "older").unwrap();
        assert_eq!(rotate_server_log(dir.path(), 1024), dir.path().join("server.log"));
        assert_eq!(std::fs::read(dir.path().join("server.log.1")).unwrap(), big, "the big file moved aside, over the older one");
        assert!(!dir.path().join("server.log").exists());
        std::fs::write(dir.path().join("server.log"), "small").unwrap();
        assert_eq!(rotate_server_log(dir.path(), 1024), dir.path().join("server.log"));
        assert_eq!(std::fs::read_to_string(dir.path().join("server.log")).unwrap(), "small");
        assert_eq!(std::fs::read(dir.path().join("server.log.1")).unwrap(), big);
        let empty = TempDir::new("nolog");
        assert_eq!(rotate_server_log(empty.path(), 1024), empty.path().join("server.log"));
    }

    #[test]
    fn the_stop_grace_outlasts_the_server_deadline() {
        assert!(SIDECAR_STOP_GRACE >= Duration::from_millis(20_000 + 1_000));
        assert!(READY_LINE_DEADLINE >= Duration::from_secs(30));
        assert!(READY_LINE_DEADLINE > SIDECAR_STOP_GRACE);
    }

    #[test]
    fn quit_state_begins_once_and_remembers_a_relaunch() {
        let quit = Quit::default();
        assert_eq!(quit.phase(), QuitPhase::Idle);
        assert!(!quit.exits_at_once());
        assert!(matches!(quit.begin(|| Some(7u8)), Began::Stop(7)));
        assert_eq!(quit.phase(), QuitPhase::Stopping);
        assert!(matches!(quit.begin(|| Some(8u8)), Began::Already));
        assert_eq!(quit.phase(), QuitPhase::Stopping);
        assert!(quit.take_relaunch().is_none());
        quit.remember_relaunch(Command::new("ancilla"));
        quit.finish();
        assert_eq!(quit.phase(), QuitPhase::Stopped);
        assert!(matches!(quit.begin(|| Some(9u8)), Began::Already));
        assert_eq!(quit.phase(), QuitPhase::Stopped);
        assert!(quit.take_relaunch().is_some());
        assert!(quit.take_relaunch().is_none());
        quit.exit_at_once();
        assert!(quit.exits_at_once());

        let empty = Quit::default();
        assert!(matches!(empty.begin(|| None::<u8>), Began::Nothing));
        assert_eq!(empty.phase(), QuitPhase::Stopped);

        let quit = Quit::default();
        let mut slot = None;
        assert_eq!(quit.admit(1u8, |value| slot = Some(value)), None);
        assert_eq!(slot, Some(1));
        assert!(matches!(quit.begin(|| slot.take()), Began::Stop(1)));
        assert_eq!(quit.admit(2u8, |value| slot = Some(value)), Some(2));
        assert_eq!(slot, None);
    }

    #[test]
    fn a_second_launch_during_the_close_is_for_the_next_copy() {
        let asked = Instant::now() + Duration::from_secs(60);
        assert!(during_close(asked + Duration::from_secs(9), asked), "the page installs an update before the window goes");
        assert!(during_close(asked - Duration::from_millis(200), asked), "the two arrived in the other order");
        assert!(!during_close(asked - Duration::from_secs(2), asked), "that one got the window it asked for");

        let launched = |quit: &Quit| quit.remember_launch(Command::new("ancilla"));
        let quit = Quit::default();
        quit.close_asked(true);
        launched(&quit);
        assert!(matches!(quit.begin(|| Some(1u8)), Began::Stop(1)));
        quit.finish();
        assert!(quit.take_relaunch().is_some(), "before the window was gone");
        assert!(quit.take_relaunch().is_none());

        let quit = Quit::default();
        assert!(matches!(quit.begin(|| Some(1u8)), Began::Stop(1)));
        launched(&quit);
        quit.finish();
        assert!(quit.take_relaunch().is_some(), "during a stop that no window's close began");

        let quit = Quit::default();
        launched(&quit);
        quit.close_asked(false);
        assert!(quit.take_relaunch().is_none(), "the window only went to the tray");

        let quit = Quit::default();
        quit.close_asked(true);
        launched(&quit);
        quit.exit_at_once();
        assert!(quit.take_relaunch().is_none(), "an update or a restart starts the next copy itself");
        quit.remember_relaunch(Command::new("ancilla"));
        assert!(quit.take_relaunch().is_some(), "the Linux reopen is such an exit, and names its copy");
    }

    #[test]
    fn the_exit_event_stops_what_no_quit_stopped_and_kills_for_an_immediate_exit() {
        let quit = Quit::default();
        assert!(matches!(quit.at_exit(|| Some(1u8)), AtExit::Stop(1)));
        assert_eq!(quit.phase(), QuitPhase::Stopping);
        assert!(matches!(quit.at_exit(|| Some(2u8)), AtExit::Nothing));
        let empty = Quit::default();
        assert!(matches!(empty.at_exit(|| None::<u8>), AtExit::Nothing));
        assert_eq!(empty.phase(), QuitPhase::Stopped);
        let stopped = Quit::default();
        assert!(matches!(stopped.begin(|| Some(3u8)), Began::Stop(3)));
        stopped.finish();
        assert!(matches!(stopped.at_exit(|| None::<u8>), AtExit::Nothing));
        let immediate = Quit::default();
        immediate.exit_at_once();
        assert!(matches!(immediate.at_exit(|| Some(4u8)), AtExit::Kill(4)));
        assert_eq!(immediate.phase(), QuitPhase::Idle);
        assert!(matches!(immediate.at_exit(|| None::<u8>), AtExit::Nothing));
    }

    #[test]
    fn stdin_eof_ends_a_listening_child_and_a_deaf_one_is_killed() {
        assert!(super::node_runs(Path::new("node")), "node is not on the PATH: this test needs it to run a child");
        let mut listening = super::command("node");
        listening
            .arg("-e")
            .arg("process.stdin.on('end', () => process.exit(0)); process.stdin.resume(); setTimeout(() => process.exit(3), 10000);")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let sidecar = Sidecar::spawn(&mut listening).unwrap();
        assert!(matches!(sidecar.stop_gracefully(Duration::from_secs(8)), StopOutcome::Exited(Some(0))));
        let mut deaf = super::command("node");
        deaf.arg("-e").arg("setInterval(() => {}, 1000);").stdout(Stdio::null()).stderr(Stdio::null());
        let sidecar = Sidecar::spawn(&mut deaf).unwrap();
        assert!(matches!(sidecar.stop_gracefully(Duration::from_millis(300)), StopOutcome::Killed));
    }

    #[test]
    fn a_close_request_ends_the_servers_input_and_leaves_the_stop_to_wait_for_it() {
        assert!(super::node_runs(Path::new("node")), "node is not on the PATH: this test needs it to run a child");
        let mut listening = super::command("node");
        listening
            .arg("-e")
            .arg("process.stdin.on('end', () => process.exit(0)); process.stdin.resume(); setTimeout(() => process.exit(3), 10000);")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let slot = std::sync::Mutex::new(Some(Sidecar::spawn(&mut listening).unwrap()));
        end_server_input(&slot);
        // The child ends by itself, told only by the end of its input.
        let mut sidecar = super::locked(&slot).take().expect("the sidecar stays for the stop");
        assert_eq!(sidecar.child.wait().unwrap().code(), Some(0));
        assert!(matches!(sidecar.stop_gracefully(Duration::from_secs(8)), StopOutcome::Exited(Some(0))));
        end_server_input(&slot);
    }

    #[cfg(unix)]
    #[test]
    fn shell_probe_answers_come_from_the_last_path_line() {
        let root = TempDir::new("probe");
        let node = root.path().join("node");
        std::fs::write(&node, "").unwrap();
        let output = format!("Welcome back\n{}\n", node.display());
        assert_eq!(select_probe_path(&output), Some(node.clone()));
        assert_eq!(select_probe_path("Welcome back\n"), None);
        assert_eq!(select_probe_path("/no/such/node-here\n"), None);
    }

    #[cfg(unix)]
    #[test]
    fn well_known_homes_only_list_installs_that_exist() {
        let home = TempDir::new("home");
        std::fs::create_dir_all(home.path().join(".volta/bin")).unwrap();
        std::fs::write(home.path().join(".volta/bin/node"), "").unwrap();
        let nodes = well_known_nodes_in(home.path());
        assert!(nodes.contains(&home.path().join(".volta/bin/node")));
        assert!(!nodes.contains(&home.path().join(".asdf/shims/node")));
    }

    #[cfg(unix)]
    #[test]
    fn nvm_resolves_to_the_newest_installed_version() {
        let home = TempDir::new("nvm");
        for version in ["v18.20.4", "v20.11.0", "v20.9.0"] {
            let dir = home.path().join(".nvm/versions/node").join(version).join("bin");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("node"), "").unwrap();
        }
        std::fs::create_dir_all(home.path().join(".nvm/versions/node/junk")).unwrap();
        let node = latest_nvm_node(home.path()).unwrap();
        assert!(node.ends_with(".nvm/versions/node/v20.11.0/bin/node"), "got {node:?}");
    }

    #[cfg(unix)]
    #[test]
    fn path_augmentation_prepends_without_duplicating() {
        let prepend = [PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")];
        assert_eq!(
            prepend_to_path(&prepend, Some(OsString::from("/usr/bin:/bin"))),
            OsString::from("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
        );
        assert_eq!(
            prepend_to_path(&prepend, Some(OsString::from("/usr/local/bin:/usr/bin"))),
            OsString::from("/opt/homebrew/bin:/usr/local/bin:/usr/bin")
        );
        assert_eq!(
            prepend_to_path(&prepend, None),
            OsString::from("/opt/homebrew/bin:/usr/local/bin")
        );
    }

    #[test]
    fn a_close_hides_only_what_can_be_brought_back_and_no_quit_wants_gone() {
        let resident = ResidentState::default();
        let quit = Quit::default();
        assert!(!resident.close_hides("main", &quit), "with no tray the main window's close quits");
        assert!(resident.close_hides("companion-hud", &quit));
        resident.set_tray_ready(true);
        *super::locked(&resident.authenticated_url) = Some("http://127.0.0.1:4100/?token=abc".into());
        assert_eq!(resident.close_hides("main", &quit), !cfg!(windows));
        quit.allow_destroy();
        assert!(!resident.close_hides("main", &quit), "a quit closes the window for good");
        assert!(!resident.close_hides("companion-hud", &quit));
    }

    #[test]
    fn a_hidden_webview_is_kept_while_it_holds_a_downloaded_update() {
        let resident = ResidentState::default();
        assert!(!resident.keeps_hidden_webview());
        resident.update_downloaded.store(true, super::Ordering::SeqCst);
        assert!(resident.keeps_hidden_webview());
    }

    #[test]
    fn resident_suppress_flag_and_static_tray_icon_behave_deterministically() {
        let resident = ResidentState::default();
        assert!(!resident.take_suppress_last_window_exit());
        resident.mark_suppress_last_window_exit();
        resident.clear_suppress_last_window_exit();
        assert!(!resident.take_suppress_last_window_exit());
        resident.mark_suppress_last_window_exit();
        assert!(resident.take_suppress_last_window_exit());
        assert!(!resident.take_suppress_last_window_exit());

        let quit = Quit::default();
        resident.set_tray_ready(true);
        assert!(!resident.should_hide_main_to_tray(&quit), "error or splash window without active backend must quit, never hide to tray");
        *super::locked(&resident.authenticated_url) = Some("http://127.0.0.1:4100/?token=abc".into());
        assert_eq!(resident.should_hide_main_to_tray(&quit), !cfg!(windows));
        quit.allow_destroy();
        assert!(!resident.should_hide_main_to_tray(&quit));

        let static_slice: &'static [u8] = &TRAY_ICON_RGBA;
        assert_eq!(static_slice.len(), 16 * 16 * 4);
    }
}

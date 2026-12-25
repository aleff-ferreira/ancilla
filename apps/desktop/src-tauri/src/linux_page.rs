//! The pages of the windows on Linux. WebKitGTK shows them in a process of its own, which can end while the app goes on.
//! The window then keeps the last picture, answers nothing and cannot be closed, because closing asks the page first.

use std::cell::RefCell;
use std::time::{Duration, Instant};

use glib::prelude::ObjectExt;
use webkit2gtk::{ffi, WebViewExt};

use crate::{error_page_url, locked, ErrorPage};
use tauri::Manager;

/// The setting that keeps 2D canvases on the graphics card (WebKitGTK 2.46 and later).
const CANVASES_ON_GPU: &str = "enable-2d-canvas-acceleration";

/// Whether this WebKitGTK gets canvases on the graphics card right. Before 2.52 it can lose count of the pictures that they
/// keep there, and then ends the page's process. Many canvases are at work while agents are: on a test machine with 2.50.4,
/// 9 of 38 Orchestrator runs lost their page within seconds, and none of 40 with the canvases in main memory. Drawing them
/// without WebGL is no way out (4 of 40).
fn canvases_on_gpu(version: (u32, u32)) -> bool {
    version >= (2, 52)
}

/// How often a page is loaded again within `WITHIN`. One that ends more often would only go on doing so.
const LOADS: usize = 3;
const WITHIN: Duration = Duration::from_secs(60);

/// When the page's process has ended.
#[derive(Default)]
struct Ends(Vec<Instant>);

impl Ends {
    /// Takes note of another end. True when the page should be loaded again.
    fn load_again(&mut self, now: Instant) -> bool {
        self.0.retain(|end| now.duration_since(*end) < WITHIN);
        self.0.push(now);
        self.0.len() <= LOADS
    }
}

/// What the window shows when loading the page again does not help.
const PAGE_ENDS_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Ancilla</title><style>html{color-scheme:light dark;background:Canvas;color:CanvasText;font:14px/1.5 system-ui,sans-serif}body{margin:0;height:100vh;display:grid;place-items:center}main{max-width:420px;padding:24px}p{color:GrayText}</style><main><h1 style=font-size:20px>Ancilla cannot show its page</h1><p>WebKitGTK, which shows it, has ended several times in a row. Close Ancilla and open it again. If that does not help, install the updates of your system.</p></main>";

/// Keeps the page of `window` from ending, as far as the app can, and loads it again when it has ended all the same.
pub fn keep_alive(window: &tauri::WebviewWindow, app: &tauri::AppHandle) {
    let app = app.clone();
    let _ = window.with_webview(move |webview| {
        let view = webview.inner();
        // SAFETY: both only return a number that is compiled into the library.
        let version = unsafe { (ffi::webkit_get_major_version(), ffi::webkit_get_minor_version()) };
        if let Some(settings) = view.settings() {
            if !canvases_on_gpu(version) && settings.find_property(CANVASES_ON_GPU).is_some() {
                settings.set_property(CANVASES_ON_GPU, false);
            }
        }
        let ends = RefCell::new(Ends::default());
        view.connect_web_process_terminated(move |view, reason| {
            let again = ends.borrow_mut().load_again(Instant::now());
            eprintln!("The process of Ancilla's page has ended ({reason:?}); {}.", if again { "loading the page again" } else { "giving up on it" });
            if again {
                view.reload();
            } else if let Some(error_page) = app.try_state::<ErrorPage>() {
                *locked(&error_page.0) = Some(PAGE_ENDS_PAGE.to_string());
                view.load_uri(&error_page_url());
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canvases_stay_off_the_graphics_card_where_webkitgtk_loses_count_of_them() {
        assert!(!canvases_on_gpu((2, 46)));
        assert!(!canvases_on_gpu((2, 50)));
        assert!(canvases_on_gpu((2, 52)));
        assert!(canvases_on_gpu((3, 0)));
    }

    #[test]
    fn a_page_is_loaded_again_until_it_ends_too_often() {
        let start = Instant::now();
        let after = |seconds| start + Duration::from_secs(seconds);
        let mut ends = Ends::default();
        assert!(ends.load_again(after(0)));
        assert!(ends.load_again(after(5)));
        assert!(ends.load_again(after(10)));
        assert!(!ends.load_again(after(15)), "the fourth time within a minute");

        let mut ends = Ends::default();
        for hour in 0..10 {
            assert!(ends.load_again(after(hour * 3600)), "once in a while is no reason to give up");
        }
    }
}

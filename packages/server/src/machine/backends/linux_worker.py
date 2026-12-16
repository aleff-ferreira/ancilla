#!/usr/bin/env python3
"""Persistent Linux GUI/AX/HID/Clipboard worker speaking NDJSON over stdio."""

from __future__ import annotations

import base64
import ctypes
import ctypes.util
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import warnings

warnings.filterwarnings("ignore", category=DeprecationWarning)

# Preserve original stdout exclusively for NDJSON responses; route any stray C/GLib/Python prints to stderr.
_PROTO_FD = os.dup(1)
_PROTO_OUT = os.fdopen(_PROTO_FD, "w", encoding="utf-8", buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr
_WRITE_LOCK = threading.Lock()


def write_ndjson(payload: dict) -> None:
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    with _WRITE_LOCK:
        _PROTO_OUT.write(line)
        _PROTO_OUT.flush()


# PyGI version pinning before any gi.repository imports.
gi = None
GLib = None
Gio = None
Gdk = None
Gtk = None
GdkPixbuf = None
GdkX11 = None
Wnck = None
Atspi = None
Image = None

try:
    import gi as _gi  # type: ignore
    gi = _gi
except Exception:
    gi = None

if gi is not None:
    try:
        from gi.repository import GLib as _GLib, Gio as _Gio  # type: ignore
        GLib = _GLib
        Gio = _Gio
    except Exception:
        GLib = None
        Gio = None

    for _mod, _ver in (("Gdk", "3.0"), ("Gtk", "3.0"), ("GdkPixbuf", "2.0"), ("GdkX11", "3.0")):
        try:
            gi.require_version(_mod, _ver)
        except Exception:
            pass
    try:
        from gi.repository import Gdk as _Gdk, Gtk as _Gtk, GdkPixbuf as _GdkPixbuf  # type: ignore
        Gdk = _Gdk
        Gtk = _Gtk
        GdkPixbuf = _GdkPixbuf
    except Exception:
        Gdk = None
        Gtk = None
        GdkPixbuf = None

    try:
        from gi.repository import GdkX11 as _GdkX11  # type: ignore
        GdkX11 = _GdkX11
    except Exception:
        GdkX11 = None

    try:
        gi.require_version("Wnck", "3.0")
        from gi.repository import Wnck as _Wnck  # type: ignore
        Wnck = _Wnck
    except Exception:
        Wnck = None

    try:
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi as _Atspi  # type: ignore
        Atspi = _Atspi
    except Exception:
        Atspi = None

try:
    from PIL import Image as _PILImage  # type: ignore
    Image = _PILImage
except Exception:
    Image = None


def pump_events(max_iters: int = 32) -> None:
    if GLib is None:
        return
    try:
        ctx = GLib.MainContext.default()
        iters = 0
        while iters < max_iters and ctx.pending():
            ctx.iteration(False)
            iters += 1
    except Exception:
        pass


# =====================================================================================================================
# X11 / XTEST ctypes bindings
# =====================================================================================================================

class _XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int),
        ("y", ctypes.c_int),
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("border_width", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("visual", ctypes.c_void_p),
        ("root", ctypes.c_ulong),
        ("c_class", ctypes.c_int),
        ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int),
        ("backing_store", ctypes.c_int),
        ("backing_planes", ctypes.c_ulong),
        ("backing_pixel", ctypes.c_ulong),
        ("save_under", ctypes.c_int),
        ("colormap", ctypes.c_ulong),
        ("map_installed", ctypes.c_int),
        ("map_state", ctypes.c_int),
        ("all_event_masks", ctypes.c_long),
        ("your_event_mask", ctypes.c_long),
        ("do_not_propagate_mask", ctypes.c_long),
        ("override_redirect", ctypes.c_int),
        ("screen", ctypes.c_void_p),
    ]


class _XClientMessageData(ctypes.Union):
    _fields_ = [
        ("b", ctypes.c_char * 20),
        ("s", ctypes.c_short * 10),
        ("l", ctypes.c_long * 5),
    ]


class _XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("data", _XClientMessageData),
    ]


_LIBX11 = None
_LIBXTST = None


def _load_x_libs():
    global _LIBX11, _LIBXTST
    if _LIBX11 is not None:
        return _LIBX11, _LIBXTST
    x11_name = ctypes.util.find_library("X11") or "libX11.so.6"
    xtst_name = ctypes.util.find_library("Xtst") or "libXtst.so.6"
    try:
        x11 = ctypes.CDLL(x11_name)
        x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x11.XOpenDisplay.restype = ctypes.c_void_p
        x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
        x11.XCloseDisplay.restype = ctypes.c_int
        x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x11.XDefaultRootWindow.restype = ctypes.c_ulong
        x11.XFlush.argtypes = [ctypes.c_void_p]
        x11.XFlush.restype = ctypes.c_int
        x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XSync.restype = ctypes.c_int
        x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x11.XInternAtom.restype = ctypes.c_ulong
        x11.XGetWindowProperty.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long,
            ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte)),
        ]
        x11.XGetWindowProperty.restype = ctypes.c_int
        x11.XFree.argtypes = [ctypes.c_void_p]
        x11.XFree.restype = ctypes.c_int
        x11.XQueryTree.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)),
            ctypes.POINTER(ctypes.c_uint),
        ]
        x11.XQueryTree.restype = ctypes.c_int
        x11.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(_XWindowAttributes)]
        x11.XGetWindowAttributes.restype = ctypes.c_int
        x11.XTranslateCoordinates.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),
        ]
        x11.XTranslateCoordinates.restype = ctypes.c_int
        x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
        x11.XSendEvent.restype = ctypes.c_int
        x11.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        x11.XSetInputFocus.restype = ctypes.c_int
        x11.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x11.XRaiseWindow.restype = ctypes.c_int
        x11.XMoveResizeWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint]
        x11.XMoveResizeWindow.restype = ctypes.c_int
        x11.XIconifyWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]
        x11.XIconifyWindow.restype = ctypes.c_int
        x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
        x11.XDefaultScreen.restype = ctypes.c_int
        x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
        x11.XStringToKeysym.restype = ctypes.c_ulong
        x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x11.XKeysymToKeycode.restype = ctypes.c_ubyte
        x11.XDisplayKeycodes.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
        x11.XDisplayKeycodes.restype = ctypes.c_int
        x11.XGetKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
        x11.XGetKeyboardMapping.restype = ctypes.POINTER(ctypes.c_ulong)
        x11.XChangeKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]
        x11.XChangeKeyboardMapping.restype = ctypes.c_int
        x11.XQueryPointer.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_uint),
        ]
        x11.XQueryPointer.restype = ctypes.c_int
        x11.XQueryKeymap.argtypes = [ctypes.c_void_p, ctypes.c_char * 32]
        x11.XQueryKeymap.restype = ctypes.c_int
        _LIBX11 = x11
    except Exception:
        _LIBX11 = False

    try:
        xtst = ctypes.CDLL(xtst_name)
        xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
        xtst.XTestFakeMotionEvent.restype = ctypes.c_int
        xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        xtst.XTestFakeButtonEvent.restype = ctypes.c_int
        xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        xtst.XTestFakeKeyEvent.restype = ctypes.c_int
        _LIBXTST = xtst
    except Exception:
        _LIBXTST = False

    return _LIBX11, _LIBXTST


# =====================================================================================================================
# AT-SPI Safe Address Discovery & Socket Preflight (prevents SIGTRAP abort)
# =====================================================================================================================

def _parse_unix_bus_address(addr: str) -> tuple[str | None, bool]:
    if not addr:
        return None, False
    for part in addr.split(";"):
        if part.startswith("unix:"):
            kv = part[5:]
            for item in kv.split(","):
                if item.startswith("path="):
                    return item[5:], False
                if item.startswith("abstract="):
                    return "\0" + item[9:], True
    return None, False


def _test_unix_socket(target: str) -> bool:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(0.8)
    try:
        sock.connect(target)
        return True
    except Exception:
        return False
    finally:
        try:
            sock.close()
        except Exception:
            pass


def resolve_atspi_bus() -> tuple[bool, str | None, str | None]:
    if Atspi is None:
        return False, None, "atspi_gi_missing"

    candidates: list[str] = []
    env_addr = os.environ.get("AT_SPI_BUS_ADDRESS", "").strip()
    if env_addr:
        candidates.append(env_addr)

    if Gio is not None:
        try:
            conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            res = conn.call_sync(
                "org.a11y.Bus",
                "/org/a11y/bus",
                "org.a11y.Bus",
                "GetAddress",
                None,
                GLib.VariantType.new("(s)"),
                Gio.DBusCallFlags.NONE,
                1000,
                None,
            )
            if res is not None:
                dbus_addr = res.unpack()[0]
                if dbus_addr and dbus_addr not in candidates:
                    candidates.append(dbus_addr)
        except Exception:
            pass

    if shutil.which("gdbus"):
        try:
            out = subprocess.check_output(
                [
                    "gdbus", "call", "--session", "--dest", "org.a11y.Bus",
                    "--object-path", "/org/a11y/bus", "--method", "org.a11y.Bus.GetAddress",
                ],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=1.5,
            ).strip()
            m = re.search(r"'([^']+)'", out)
            if m and m.group(1) not in candidates:
                candidates.append(m.group(1))
        except Exception:
            pass

    if shutil.which("xprop") and os.environ.get("DISPLAY"):
        try:
            out = subprocess.check_output(
                ["xprop", "-root", "AT_SPI_BUS"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=1.0,
            ).strip()
            m = re.search(r'"([^"]+)"', out)
            if m and m.group(1) not in candidates:
                candidates.append(m.group(1))
        except Exception:
            pass

    for cand in candidates:
        sock_path, _is_abs = _parse_unix_bus_address(cand)
        if sock_path and _test_unix_socket(sock_path):
            os.environ["AT_SPI_BUS_ADDRESS"] = cand
            return True, cand, None

    return False, None, "atspi_bus_unavailable"


# =====================================================================================================================
# Key mapping & HID
# =====================================================================================================================

_KEY_NAME_ALIASES = {
    "return": "Return",
    "enter": "Return",
    "tab": "Tab",
    "escape": "Escape",
    "esc": "Escape",
    "backspace": "BackSpace",
    "delete": "Delete",
    "del": "Delete",
    "forwarddelete": "Delete",
    "insert": "Insert",
    "ins": "Insert",
    "home": "Home",
    "end": "End",
    "pageup": "Page_Up",
    "page_up": "Page_Up",
    "pgup": "Page_Up",
    "pagedown": "Page_Down",
    "page_down": "Page_Down",
    "pgdn": "Page_Down",
    "up": "Up",
    "arrowup": "Up",
    "down": "Down",
    "arrowdown": "Down",
    "left": "Left",
    "arrowleft": "Left",
    "right": "Right",
    "arrowright": "Right",
    "space": "space",
    " ": "space",
    "ctrl": "Control_L",
    "control": "Control_L",
    "control_l": "Control_L",
    "control_r": "Control_R",
    "lctrl": "Control_L",
    "rctrl": "Control_R",
    "shift": "Shift_L",
    "shift_l": "Shift_L",
    "shift_r": "Shift_R",
    "lshift": "Shift_L",
    "rshift": "Shift_R",
    "alt": "Alt_L",
    "option": "Alt_L",
    "alt_l": "Alt_L",
    "alt_r": "Alt_R",
    "lalt": "Alt_L",
    "ralt": "Alt_R",
    "meta": "Super_L",
    "super": "Super_L",
    "win": "Super_L",
    "cmd": "Super_L",
    "command": "Super_L",
    "super_l": "Super_L",
    "super_r": "Super_R",
    "capslock": "Caps_Lock",
    "caps_lock": "Caps_Lock",
    "numlock": "Num_Lock",
    "num_lock": "Num_Lock",
    "scrolllock": "Scroll_Lock",
    "scroll_lock": "Scroll_Lock",
    "printscreen": "Print",
    "print_screen": "Print",
    "print": "Print",
    "pause": "Pause",
    "menu": "Menu",
    "f1": "F1", "f2": "F2", "f3": "F3", "f4": "F4",
    "f5": "F5", "f6": "F6", "f7": "F7", "f8": "F8",
    "f9": "F9", "f10": "F10", "f11": "F11", "f12": "F12",
    "f13": "F13", "f14": "F14", "f15": "F15", "f16": "F16",
    "f17": "F17", "f18": "F18", "f19": "F19", "f20": "F20",
    "f21": "F21", "f22": "F22", "f23": "F23", "f24": "F24",
}

_MODIFIER_KEYSYMS = {
    "ctrl": "Control_L",
    "control": "Control_L",
    "shift": "Shift_L",
    "alt": "Alt_L",
    "option": "Alt_L",
    "meta": "Super_L",
    "super": "Super_L",
    "win": "Super_L",
    "cmd": "Super_L",
    "command": "Super_L",
}


class LinuxWorker:
    def __init__(self) -> None:
        self.dpy = None
        self.gtk_ok = False
        if Gtk is not None and Gdk is not None and (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
            try:
                self.gtk_ok = bool(Gtk.init_check([])[0])
            except Exception:
                self.gtk_ok = False

        x11, xtst = _load_x_libs()
        self.x11 = x11 if x11 else None
        self.xtst = xtst if xtst else None
        if self.x11 and os.environ.get("DISPLAY"):
            try:
                disp = os.environ.get("DISPLAY", "").encode("utf-8")
                self.dpy = self.x11.XOpenDisplay(disp if disp else None)
            except Exception:
                self.dpy = None

        self._configure_atspi_timeout()
        self.atspi_ok, self.atspi_addr, self.atspi_reason = resolve_atspi_bus()
        self.held_buttons: set[int] = set()
        self.held_keys: list[str] = []
        self.ax_node_cache: dict[str, dict[str, object]] = {}
        self.ax_table_order: list[str] = []
        self._proc_btime: float | None = None
        self._clk_tck: float = float(os.sysconf("SC_CLK_TCK"))

    def close(self) -> None:
        if self.x11 and self.dpy:
            try:
                self.x11.XCloseDisplay(self.dpy)
            except Exception:
                pass
            self.dpy = None

    def _configure_atspi_timeout(self) -> None:
        if Atspi is not None and hasattr(Atspi, "set_timeout"):
            try:
                Atspi.set_timeout(5000, 5000)
            except Exception:
                pass

    def _ensure_atspi(self) -> bool:
        if not self.atspi_ok:
            self.atspi_ok, self.atspi_addr, self.atspi_reason = resolve_atspi_bus()
        if self.atspi_ok:
            self._configure_atspi_timeout()
        return self.atspi_ok

    def _display_server(self) -> str:
        if os.environ.get("WAYLAND_DISPLAY"):
            return "wayland"
        return "x11"

    def capabilities(self, refresh_atspi: bool = True) -> dict:
        if refresh_atspi and not self.atspi_ok:
            self._ensure_atspi()
        has_display = bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))
        has_xtest = bool(self.dpy and self.xtst)
        has_cli_hid = bool(shutil.which("xdotool") or shutil.which("ydotool") or shutil.which("wtype"))
        has_cap = bool(
            (self.gtk_ok and Gdk is not None)
            or shutil.which("grim")
            or shutil.which("scrot")
            or shutil.which("ffmpeg")
        )
        has_clip = bool(
            (self.gtk_ok and Gtk is not None)
            or shutil.which("wl-copy")
            or shutil.which("xclip")
            or shutil.which("xsel")
        )
        has_win = bool(
            (self.gtk_ok and Wnck is not None)
            or self.dpy
            or shutil.which("wmctrl")
        )
        reasons: list[str] = []
        if not has_display:
            reasons.append("no_display_server")
        if not self.atspi_ok and self.atspi_reason:
            reasons.append(self.atspi_reason)
        if not has_xtest and not has_cli_hid:
            reasons.append("hid_unavailable")
        if not has_cap:
            reasons.append("screen_capture_unavailable")
        if not has_clip:
            reasons.append("clipboard_unavailable")
        if not has_win:
            reasons.append("window_manager_unavailable")
        displays = self._safe_list_displays()
        return {
            "ax": bool(self.atspi_ok),
            "hid": bool(has_xtest or has_cli_hid),
            "screenCapture": bool(has_cap),
            "clipboard": bool(has_clip),
            "windowManage": bool(has_win),
            "multiDisplay": len(displays) > 1,
            "displayServer": self._display_server(),
            "degradedReasons": reasons,
        }

    def _safe_list_displays(self) -> list[dict]:
        try:
            return self.list_displays()
        except Exception:
            return []

    def _server_time(self) -> int:
        if GdkX11 is not None and Gdk is not None:
            try:
                root = Gdk.get_default_root_window()
                if root is not None:
                    return int(GdkX11.x11_get_server_time(root))
            except Exception:
                pass
        return 0

    def _proc_start_time_ms(self, pid: int) -> int | None:
        if pid <= 0:
            return None
        try:
            if self._proc_btime is None:
                with open("/proc/stat", "r", encoding="utf-8") as f:
                    for line in f:
                        if line.startswith("btime "):
                            self._proc_btime = float(line.split()[1])
                            break
            if self._proc_btime is None:
                return None
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8") as f:
                raw = f.read()
            rp = raw.rfind(")")
            if rp < 0:
                return None
            fields = raw[rp + 2:].split()
            if len(fields) <= 19:
                return None
            start_ticks = float(fields[19])
            return int(round((self._proc_btime + start_ticks / self._clk_tck) * 1000.0))
        except Exception:
            return None

    # -----------------------------------------------------------------------------------------------------------------
    # Displays
    # -----------------------------------------------------------------------------------------------------------------

    def list_displays(self) -> list[dict]:
        pump_events()
        displays: list[dict] = []
        if self.gtk_ok and Gdk is not None:
            disp = Gdk.Display.get_default()
            if disp is not None:
                n = disp.get_n_monitors()
                for i in range(n):
                    mon = disp.get_monitor(i)
                    geom = mon.get_geometry()
                    wa = mon.get_workarea()
                    scale = max(1, int(mon.get_scale_factor()))
                    w_mm = int(mon.get_width_mm())
                    px_w = int(geom.width) * scale
                    px_h = int(geom.height) * scale
                    dpi = round(px_w / (w_mm / 25.4)) if w_mm > 0 else round(96 * scale)
                    name = mon.get_model() or mon.get_manufacturer() or f"Display-{i}"
                    displays.append({
                        "id": f"display-{i}",
                        "name": str(name),
                        "primary": bool(mon.is_primary()) if hasattr(mon, "is_primary") else (i == 0),
                        "bounds": {"x": int(geom.x), "y": int(geom.y), "width": int(geom.width), "height": int(geom.height)},
                        "workArea": {"x": int(wa.x), "y": int(wa.y), "width": int(wa.width), "height": int(wa.height)},
                        "scaleFactor": scale,
                        "width": px_w,
                        "height": px_h,
                        "dpi": dpi,
                    })
                if displays:
                    if not any(d["primary"] for d in displays):
                        displays[0]["primary"] = True
                    return displays

        if shutil.which("xrandr") and os.environ.get("DISPLAY"):
            try:
                out = subprocess.check_output(["xrandr", "--query"], stderr=subprocess.DEVNULL, text=True, timeout=3.0)
                idx = 0
                for line in out.splitlines():
                    if " connected" not in line:
                        continue
                    m = re.search(r"(\d+)x(\d+)\+(-?\d+)\+(-?\d+)", line)
                    if not m:
                        continue
                    w, h, x, y = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))
                    mm = re.search(r"(\d+)mm x (\d+)mm", line)
                    w_mm = int(mm.group(1)) if mm else 0
                    dpi = round(w / (w_mm / 25.4)) if w_mm > 0 else 96
                    name = line.split()[0]
                    displays.append({
                        "id": f"display-{idx}",
                        "name": name,
                        "primary": (" primary " in line) or idx == 0,
                        "bounds": {"x": x, "y": y, "width": w, "height": h},
                        "workArea": {"x": x, "y": y, "width": w, "height": h},
                        "scaleFactor": 1,
                        "width": w,
                        "height": h,
                        "dpi": dpi,
                    })
                    idx += 1
                if displays:
                    if not any(d["primary"] for d in displays):
                        displays[0]["primary"] = True
                    return displays
            except Exception:
                pass

        raise RuntimeError("No active displays available")

    # -----------------------------------------------------------------------------------------------------------------
    # Screen capture
    # -----------------------------------------------------------------------------------------------------------------

    def _pixbuf_to_pil(self, pb) -> "PIL.Image.Image":
        if Image is None:
            raise RuntimeError("PIL is required for screen encoding")
        w = int(pb.get_width())
        h = int(pb.get_height())
        rowstride = int(pb.get_rowstride())
        has_alpha = bool(pb.get_has_alpha())
        n_ch = int(pb.get_n_channels())
        pixels = pb.get_pixels()
        mode = "RGBA" if (has_alpha or n_ch == 4) else "RGB"
        img = Image.frombuffer(mode, (w, h), pixels, "raw", mode, rowstride, 1)
        return img.convert("RGBA")

    def observe_screen(self, params: dict) -> dict:
        pump_events()
        x = int(params["x"])
        y = int(params["y"])
        w = int(params["width"])
        h = int(params["height"])
        fmt = str(params.get("format") or "png")
        quality = max(1, min(100, int(params.get("quality") or 80)))
        max_width = params.get("maxWidth")
        include_image = params.get("includeImage", True) is not False

        img = None
        if self.gtk_ok and Gdk is not None:
            root = Gdk.get_default_root_window()
            if root is not None:
                pb = Gdk.pixbuf_get_from_window(root, x, y, w, h)
                if pb is not None:
                    img = self._pixbuf_to_pil(pb)

        if img is None and os.environ.get("WAYLAND_DISPLAY") and shutil.which("grim") and Image is not None:
            geom_arg = f"{x},{y} {w}x{h}"
            png_bytes = subprocess.check_output(["grim", "-g", geom_arg, "-"], stderr=subprocess.DEVNULL, timeout=5.0)
            img = Image.open(io.BytesIO(png_bytes)).convert("RGBA")

        if img is None and shutil.which("scrot") and os.environ.get("DISPLAY") and Image is not None:
            tmp_file = tempfile.NamedTemporaryFile(prefix="ancilla-scrot-", suffix=".png", delete=False)
            tmp_path = tmp_file.name
            tmp_file.close()
            try:
                os.chmod(tmp_path, 0o600)
                subprocess.check_call(["scrot", "-a", f"{x},{y},{w},{h}", "-o", tmp_path], stderr=subprocess.DEVNULL, timeout=5.0)
                img = Image.open(tmp_path).convert("RGBA")
            finally:
                try:
                    os.unlink(tmp_path)
                except Exception:
                    pass

        if img is None and shutil.which("ffmpeg") and os.environ.get("DISPLAY") and Image is not None:
            disp = os.environ.get("DISPLAY", ":0")
            png_bytes = subprocess.check_output(
                [
                    "ffmpeg", "-y", "-f", "x11grab", "-video_size", f"{w}x{h}",
                    "-i", f"{disp}+{x},{y}", "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-",
                ],
                stderr=subprocess.DEVNULL,
                timeout=6.0,
            )
            img = Image.open(io.BytesIO(png_bytes)).convert("RGBA")

        if img is None:
            raise RuntimeError("Unable to capture screen via Gdk, grim, scrot, or ffmpeg")

        if max_width is not None and int(max_width) > 0 and img.width > int(max_width):
            target_w = int(max_width)
            target_h = max(1, int(round(img.height * (target_w / float(img.width)))))
            img = img.resize((target_w, target_h), Image.Resampling.BILINEAR)

        out_w, out_h = img.size
        if not include_image:
            return {"width": out_w, "height": out_h, "bufferBase64": "", "mimeType": "image/png"}

        if fmt == "raw":
            raw_bytes = img.tobytes("raw", "RGBA")
            return {
                "width": out_w,
                "height": out_h,
                "bufferBase64": base64.b64encode(raw_bytes).decode("ascii"),
                "mimeType": "application/octet-stream",
            }
        if fmt == "jpeg":
            buf = io.BytesIO()
            img.convert("RGB").save(buf, format="JPEG", quality=quality)
            return {
                "width": out_w,
                "height": out_h,
                "bufferBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
                "mimeType": "image/jpeg",
            }

        buf = io.BytesIO()
        img.save(buf, format="PNG", compress_level=1)
        return {
            "width": out_w,
            "height": out_h,
            "bufferBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
            "mimeType": "image/png",
        }

    # -----------------------------------------------------------------------------------------------------------------
    # Window enumeration & management
    # -----------------------------------------------------------------------------------------------------------------

    def _x11_get_prop_bytes(self, xid: int, atom_name: str, prop_type: int = 0) -> tuple[bytes | None, int]:
        if not self.x11 or not self.dpy:
            return None, 0
        atom = self.x11.XInternAtom(self.dpy, atom_name.encode("ascii"), False)
        if not atom:
            return None, 0
        actual_type = ctypes.c_ulong(0)
        actual_fmt = ctypes.c_int(0)
        nitems = ctypes.c_ulong(0)
        bytes_after = ctypes.c_ulong(0)
        prop = ctypes.POINTER(ctypes.c_ubyte)()
        rc = self.x11.XGetWindowProperty(
            self.dpy, xid, atom, 0, 65536, False, prop_type,
            ctypes.byref(actual_type), ctypes.byref(actual_fmt),
            ctypes.byref(nitems), ctypes.byref(bytes_after), ctypes.byref(prop),
        )
        if rc != 0 or not prop:
            return None, 0
        try:
            fmt = int(actual_fmt.value)
            cnt = int(nitems.value)
            if fmt == 8:
                sz = cnt
            elif fmt == 16:
                sz = cnt * 2
            elif fmt == 32:
                sz = cnt * ctypes.sizeof(ctypes.c_long)
            else:
                sz = 0
            data = ctypes.string_at(prop, sz) if sz > 0 else b""
            return data, fmt
        finally:
            self.x11.XFree(prop)

    def _x11_get_ulong_list(self, xid: int, atom_name: str) -> list[int]:
        data, fmt = self._x11_get_prop_bytes(xid, atom_name)
        if not data or fmt != 32:
            return []
        stride = ctypes.sizeof(ctypes.c_long)
        res = []
        for i in range(0, len(data) - stride + 1, stride):
            res.append(int.from_bytes(data[i:i + stride], sys.byteorder, signed=False))
        return res

    def _x11_get_atom_names(self, xid: int, atom_name: str) -> list[str]:
        if not self.x11 or not self.dpy:
            return []
        vals = self._x11_get_ulong_list(xid, atom_name)
        names: list[str] = []
        self.x11.XGetAtomName.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.x11.XGetAtomName.restype = ctypes.c_void_p
        for a in vals:
            if not a:
                continue
            ptr = self.x11.XGetAtomName(self.dpy, a)
            if ptr:
                try:
                    names.append(ctypes.cast(ptr, ctypes.c_char_p).value.decode("utf-8", "replace"))
                finally:
                    self.x11.XFree(ptr)
        return names

    def _x11_get_text_prop(self, xid: int, atom_name: str) -> str:
        data, _ = self._x11_get_prop_bytes(xid, atom_name)
        if not data:
            return ""
        return data.split(b"\x00", 1)[0].decode("utf-8", "replace")

    def _x11_get_wm_class(self, xid: int) -> str:
        data, _ = self._x11_get_prop_bytes(xid, "WM_CLASS")
        if not data:
            return ""
        parts = [p.decode("utf-8", "replace") for p in data.split(b"\x00") if p]
        return parts[-1] if parts else ""

    def _x11_window_bounds(self, xid: int) -> dict | None:
        if not self.x11 or not self.dpy:
            return None
        attr = _XWindowAttributes()
        if self.x11.XGetWindowAttributes(self.dpy, xid, ctypes.byref(attr)) == 0:
            return None
        root = self.x11.XDefaultRootWindow(self.dpy)
        rx = ctypes.c_int(0)
        ry = ctypes.c_int(0)
        child = ctypes.c_ulong(0)
        self.x11.XTranslateCoordinates(self.dpy, xid, root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child))
        return {
            "x": int(rx.value),
            "y": int(ry.value),
            "width": int(attr.width),
            "height": int(attr.height),
            "viewable": attr.map_state == 2,
            "override_redirect": bool(attr.override_redirect),
        }

    def _assign_display_id(self, bounds: dict, displays: list[dict]) -> tuple[str | None, int | None]:
        cx = bounds["x"] + bounds["width"] / 2.0
        cy = bounds["y"] + bounds["height"] / 2.0
        for idx, d in enumerate(displays):
            b = d["bounds"]
            if b["x"] <= cx < b["x"] + b["width"] and b["y"] <= cy < b["y"] + b["height"]:
                return d["id"], idx
        if displays:
            return displays[0]["id"], 0
        return None, None

    def list_windows(self) -> list[dict]:
        pump_events()
        displays = self._safe_list_displays()
        windows: list[dict] = []

        if self.gtk_ok and Wnck is not None:
            try:
                scr = Wnck.Screen.get_default()
                if scr is not None:
                    scr.force_update()
                    pump_events()
                    active = scr.get_active_window()
                    active_xid = int(active.get_xid()) if active is not None else 0
                    for w in scr.get_windows():
                        wtype = w.get_window_type()
                        if wtype in (Wnck.WindowType.DESKTOP, Wnck.WindowType.DOCK):
                            continue
                        xid = int(w.get_xid())
                        gx, gy, gw, gh = w.get_geometry()
                        if gw <= 0 or gh <= 0:
                            continue
                        pid = int(w.get_pid() or 0)
                        app_obj = w.get_application()
                        app_name = (app_obj.get_name() if app_obj is not None else "") or ""
                        title = w.get_name() or ""
                        bounds = {"x": int(gx), "y": int(gy), "width": int(gw), "height": int(gh)}
                        disp_id, mon_idx = self._assign_display_id(bounds, displays)
                        minimized = bool(w.is_minimized())
                        start_time = self._proc_start_time_ms(pid)
                        win_obj = {
                            "id": f"0x{xid:08x}",
                            "title": str(title),
                            "appName": str(app_name or title),
                            "pid": pid,
                            "bounds": bounds,
                            "displayId": disp_id,
                            "monitorIndex": mon_idx,
                            "focused": bool(w.is_active()) or (active_xid != 0 and xid == active_xid),
                            "minimized": minimized,
                            "maximized": bool(w.is_maximized()),
                            "visible": not minimized,
                        }
                        if start_time is not None:
                            win_obj["startTime"] = start_time
                        windows.append(win_obj)
            except Exception:
                windows = []

        if not windows and self.x11 and self.dpy:
            root = self.x11.XDefaultRootWindow(self.dpy)
            active_list = self._x11_get_ulong_list(root, "_NET_ACTIVE_WINDOW")
            active_xid = active_list[0] if active_list else 0
            client_xids = self._x11_get_ulong_list(root, "_NET_CLIENT_LIST")
            if not client_xids:
                r_ret = ctypes.c_ulong(0)
                p_ret = ctypes.c_ulong(0)
                children = ctypes.POINTER(ctypes.c_ulong)()
                n_children = ctypes.c_uint(0)
                if self.x11.XQueryTree(
                    self.dpy, root, ctypes.byref(r_ret), ctypes.byref(p_ret),
                    ctypes.byref(children), ctypes.byref(n_children),
                ) != 0 and children:
                    try:
                        client_xids = [int(children[i]) for i in range(int(n_children.value))]
                    finally:
                        self.x11.XFree(children)

            for xid in client_xids:
                b = self._x11_window_bounds(xid)
                if not b or b["width"] <= 0 or b["height"] <= 0:
                    continue
                if b["override_redirect"] and not b["viewable"]:
                    continue
                states = self._x11_get_atom_names(xid, "_NET_WM_STATE")
                wtypes = self._x11_get_atom_names(xid, "_NET_WM_WINDOW_TYPE")
                if any(t.endswith("_DESKTOP") or t.endswith("_DOCK") for t in wtypes):
                    continue
                title = self._x11_get_text_prop(xid, "_NET_WM_NAME") or self._x11_get_text_prop(xid, "WM_NAME")
                app_name = self._x11_get_wm_class(xid) or title
                if not title and not app_name and not b["viewable"]:
                    continue
                pid_list = self._x11_get_ulong_list(xid, "_NET_WM_PID")
                pid = int(pid_list[0]) if pid_list else 0
                minimized = "_NET_WM_STATE_HIDDEN" in states
                maximized = (
                    "_NET_WM_STATE_MAXIMIZED_VERT" in states and "_NET_WM_STATE_MAXIMIZED_HORZ" in states
                )
                bounds = {"x": b["x"], "y": b["y"], "width": b["width"], "height": b["height"]}
                disp_id, mon_idx = self._assign_display_id(bounds, displays)
                start_time = self._proc_start_time_ms(pid)
                win_obj = {
                    "id": f"0x{xid:08x}",
                    "title": title,
                    "appName": app_name,
                    "pid": pid,
                    "bounds": bounds,
                    "displayId": disp_id,
                    "monitorIndex": mon_idx,
                    "focused": (active_xid != 0 and xid == active_xid),
                    "minimized": minimized,
                    "maximized": maximized,
                    "visible": bool(b["viewable"]) and not minimized,
                }
                if start_time is not None:
                    win_obj["startTime"] = start_time
                windows.append(win_obj)

        if not windows and shutil.which("wmctrl") and os.environ.get("DISPLAY"):
            try:
                out = subprocess.check_output(["wmctrl", "-lpG"], stderr=subprocess.DEVNULL, text=True, timeout=3.0)
                for line in out.splitlines():
                    parts = line.split(None, 7)
                    if len(parts) < 8:
                        continue
                    xid = int(parts[0], 16)
                    pid = int(parts[2])
                    bx, by, bw, bh = int(parts[3]), int(parts[4]), int(parts[5]), int(parts[6])
                    title = parts[7]
                    bounds = {"x": bx, "y": by, "width": bw, "height": bh}
                    disp_id, mon_idx = self._assign_display_id(bounds, displays)
                    start_time = self._proc_start_time_ms(pid)
                    win_obj = {
                        "id": f"0x{xid:08x}",
                        "title": title,
                        "appName": title,
                        "pid": pid,
                        "bounds": bounds,
                        "displayId": disp_id,
                        "monitorIndex": mon_idx,
                        "focused": False,
                        "minimized": False,
                        "maximized": False,
                        "visible": True,
                    }
                    if start_time is not None:
                        win_obj["startTime"] = start_time
                    windows.append(win_obj)
            except Exception:
                pass

        return windows

    def _parse_xid(self, win_id: str | None) -> int | None:
        if not win_id:
            return None
        s = str(win_id).strip()
        try:
            return int(s, 16) if s.lower().startswith("0x") else int(s, 10)
        except Exception:
            return None

    def _send_net_wm_client_msg(self, xid: int, msg_type: str, data_l: list[int]) -> bool:
        if not self.x11 or not self.dpy:
            return False
        root = self.x11.XDefaultRootWindow(self.dpy)
        atom = self.x11.XInternAtom(self.dpy, msg_type.encode("ascii"), False)
        ev = _XClientMessageEvent()
        ev.type = 33  # ClientMessage
        ev.serial = 0
        ev.send_event = 1
        ev.display = self.dpy
        ev.window = xid
        ev.message_type = atom
        ev.format = 32
        for i in range(min(5, len(data_l))):
            ev.data.l[i] = int(data_l[i])
        # SubstructureRedirectMask | SubstructureNotifyMask = (1<<20) | (1<<19)
        self.x11.XSendEvent(self.dpy, root, False, (1 << 20) | (1 << 19), ctypes.byref(ev))
        self.x11.XSync(self.dpy, False)
        return True

    def _find_wnck_window(self, xid: int):
        if not self.gtk_ok or Wnck is None:
            return None
        scr = Wnck.Screen.get_default()
        if scr is None:
            return None
        scr.force_update()
        pump_events()
        for w in scr.get_windows():
            if int(w.get_xid()) == xid:
                return w
        return None

    def manage_window(self, params: dict) -> dict:
        op = params.get("op")
        wins = self.list_windows()
        target = None
        if op == "focus":
            wid = self._parse_xid(params.get("windowId"))
            pid = params.get("pid")
            title_q = str(params.get("title") or "").lower()
            app_q = str(params.get("appName") or "").lower()
            for w in wins:
                wxid = self._parse_xid(w["id"])
                if wid is not None:
                    if wxid != wid:
                        continue
                    if pid is not None and w["pid"] != int(pid):
                        continue
                    if title_q and title_q not in w["title"].lower():
                        continue
                    if app_q and app_q not in w["appName"].lower():
                        continue
                    target = w
                    break
                elif (
                    (pid is not None or title_q or app_q)
                    and (pid is None or w["pid"] == int(pid))
                    and (not title_q or title_q in w["title"].lower())
                    and (not app_q or app_q in w["appName"].lower())
                ):
                    target = w
                    break
            if not target:
                return {"ok": False}
            xid = self._parse_xid(target["id"])
            assert xid is not None
            ts = self._server_time()
            wnck_w = self._find_wnck_window(xid)
            if wnck_w is not None:
                if wnck_w.is_minimized():
                    wnck_w.unminimize(ts)
                wnck_w.activate(ts)
                pump_events()
            if self.x11 and self.dpy:
                self._send_net_wm_client_msg(xid, "_NET_ACTIVE_WINDOW", [1, ts, 0, 0, 0])
                self.x11.XRaiseWindow(self.dpy, xid)
                try:
                    self.x11.XSetInputFocus(self.dpy, xid, 1, 0)
                except Exception:
                    pass
                self.x11.XSync(self.dpy, False)
            elif shutil.which("wmctrl"):
                subprocess.call(["wmctrl", "-i", "-a", target["id"]], stderr=subprocess.DEVNULL, timeout=2.0)
            pump_events()
            updated = [w for w in self.list_windows() if self._parse_xid(w["id"]) == xid]
            if updated:
                updated[0]["focused"] = True
                return updated[0]
            target["focused"] = True
            return target

        wid = self._parse_xid(params.get("windowId"))
        if wid is None:
            return {"ok": False}
        for w in wins:
            if self._parse_xid(w["id"]) == wid:
                target = w
                break
        if not target:
            return {"ok": False}

        ts = self._server_time()
        wnck_w = self._find_wnck_window(wid)

        if op == "move_resize":
            nx = int(round(params["x"]))
            ny = int(round(params["y"]))
            nw = max(1, int(round(params["width"])))
            nh = max(1, int(round(params["height"])))
            if wnck_w is not None:
                if wnck_w.is_maximized():
                    wnck_w.unmaximize()
                mask = (
                    Wnck.WindowMoveResizeMask.X
                    | Wnck.WindowMoveResizeMask.Y
                    | Wnck.WindowMoveResizeMask.WIDTH
                    | Wnck.WindowMoveResizeMask.HEIGHT
                )
                wnck_w.set_geometry(Wnck.WindowGravity.STATIC, mask, nx, ny, nw, nh)
                pump_events()
            if self.x11 and self.dpy:
                max_h = self.x11.XInternAtom(self.dpy, b"_NET_WM_STATE_MAXIMIZED_HORZ", False)
                max_v = self.x11.XInternAtom(self.dpy, b"_NET_WM_STATE_MAXIMIZED_VERT", False)
                self._send_net_wm_client_msg(wid, "_NET_WM_STATE", [0, max_h, max_v, 1, 0])
                self.x11.XMoveResizeWindow(self.dpy, wid, nx, ny, nw, nh)
                self.x11.XSync(self.dpy, False)
            elif shutil.which("wmctrl"):
                subprocess.call(["wmctrl", "-i", "-r", target["id"], "-e", f"0,{nx},{ny},{nw},{nh}"], stderr=subprocess.DEVNULL, timeout=2.0)
            pump_events()
            updated = [w for w in self.list_windows() if self._parse_xid(w["id"]) == wid]
            return updated[0] if updated else {**target, "bounds": {"x": nx, "y": ny, "width": nw, "height": nh}}

        if op == "state":
            state = params.get("state")
            if state == "minimize":
                if wnck_w is not None:
                    wnck_w.minimize()
                elif self.x11 and self.dpy:
                    scr = self.x11.XDefaultScreen(self.dpy)
                    self.x11.XIconifyWindow(self.dpy, wid, scr)
                    self.x11.XSync(self.dpy, False)
            elif state == "maximize":
                if wnck_w is not None:
                    wnck_w.maximize()
                elif self.x11 and self.dpy:
                    max_h = self.x11.XInternAtom(self.dpy, b"_NET_WM_STATE_MAXIMIZED_HORZ", False)
                    max_v = self.x11.XInternAtom(self.dpy, b"_NET_WM_STATE_MAXIMIZED_VERT", False)
                    self._send_net_wm_client_msg(wid, "_NET_WM_STATE", [1, max_h, max_v, 1, 0])
            elif state == "restore":
                if wnck_w is not None:
                    if wnck_w.is_minimized():
                        wnck_w.unminimize(ts)
                    if wnck_w.is_maximized():
                        wnck_w.unmaximize()
                elif self.x11 and self.dpy:
                    max_h = self.x11.XInternAtom(self.dpy, b"_NET_WM_STATE_MAXIMIZED_HORZ", False)
                    max_v = self.x11.XInternAtom(self.dpy, b"_NET_WM_STATE_MAXIMIZED_VERT", False)
                    self._send_net_wm_client_msg(wid, "_NET_WM_STATE", [0, max_h, max_v, 1, 0])
                    self._send_net_wm_client_msg(wid, "_NET_ACTIVE_WINDOW", [1, ts, 0, 0, 0])
            elif state == "close":
                if wnck_w is not None:
                    wnck_w.close(ts)
                elif self.x11 and self.dpy:
                    self._send_net_wm_client_msg(wid, "_NET_CLOSE_WINDOW", [ts, 1, 0, 0, 0])
                pump_events()
                return {"ok": True}
            pump_events()
            updated = [w for w in self.list_windows() if self._parse_xid(w["id"]) == wid]
            return updated[0] if updated else target

        return {"ok": False}

    # -----------------------------------------------------------------------------------------------------------------
    # Accessibility (AT-SPI 2.0 static calls + password subtree guard)
    # -----------------------------------------------------------------------------------------------------------------

    def _cache_ax_nodes(self, table_id: str, node_map: dict[str, object]) -> None:
        self.ax_node_cache[table_id] = node_map
        if table_id in self.ax_table_order:
            self.ax_table_order.remove(table_id)
        self.ax_table_order.append(table_id)
        while len(self.ax_table_order) > 16:
            old = self.ax_table_order.pop(0)
            self.ax_node_cache.pop(old, None)

    def _is_secure_atspi_node(self, node, role_code: int, role_name: str, states: list[str]) -> bool:
        if role_code == 40:
            return True
        low_role = role_name.lower()
        if "password" in low_role:
            return True
        for st in states:
            low_st = st.lower()
            if low_st == "password":
                return True
            if low_st == "protected" and any(k in low_role for k in ("text", "field", "edit", "entry", "input")):
                return True
        return False

    def _map_atspi_role(self, role_code: int, role_name: str) -> str:
        low = role_name.lower().replace(" ", "_")
        if role_code == 40 or "password" in low:
            return "password"
        if low == "push_button":
            return "button"
        if low == "text":
            return "textfield"
        return low or "unknown"

    def query_ax(self, params: dict) -> dict:
        pump_events()
        if not self.atspi_ok:
            self._ensure_atspi()
        if not self.atspi_ok or Atspi is None:
            return {
                "unavailable": True,
                "reason": self.atspi_reason or "atspi_unavailable",
                "app": params.get("appName") or "Desktop",
                "pid": int(params.get("pid") or 0),
                "elements": [],
            }

        target_pid = params.get("pid")
        target_title = str(params.get("windowTitle") or "").strip()
        table_id = str(params.get("tableId") or f"ax-linux-{int(time.time() * 1000)}")

        desktop = Atspi.get_desktop(0)
        try:
            n_apps = desktop.get_child_count() if desktop is not None else 0
        except Exception:
            n_apps = 0
        if desktop is None or n_apps <= 0:
            pump_events()
            time.sleep(0.15)
            desktop = Atspi.get_desktop(0)
            try:
                n_apps = desktop.get_child_count() if desktop is not None else 0
            except Exception:
                n_apps = 0
        if desktop is None:
            return {
                "unavailable": True,
                "reason": "atspi_desktop_null",
                "app": params.get("appName") or "Desktop",
                "pid": int(target_pid or 0),
                "elements": [],
            }
        chosen_root = None
        chosen_app_name = str(params.get("appName") or "")
        chosen_pid = int(target_pid or 0)
        chosen_title = target_title

        # Pass 1: match explicit target_pid / target_title, or active/focused window across apps
        fallback_root = None
        fallback_app = ""
        fallback_pid = 0
        fallback_title = ""

        for i in range(n_apps):
            app = desktop.get_child_at_index(i)
            if app is None:
                continue
            try:
                apid = int(app.get_process_id())
            except Exception:
                apid = 0
            if target_pid is not None and apid != int(target_pid):
                continue
            aname = str(app.get_name() or "")
            n_wins = app.get_child_count()
            matched_win = None
            active_win = None
            for wi in range(n_wins):
                wn = app.get_child_at_index(wi)
                if wn is None:
                    continue
                wname = str(wn.get_name() or "")
                try:
                    st_list = [s.value_nick for s in wn.get_state_set().get_states()]
                except Exception:
                    st_list = []
                if target_title and (target_title == wname or target_title.lower() in wname.lower()):
                    matched_win = wn
                    break
                if "active" in st_list or "focused" in st_list:
                    active_win = wn
            if matched_win is not None:
                chosen_root = matched_win
                chosen_app_name = chosen_app_name or aname
                chosen_pid = chosen_pid if chosen_pid > 0 else apid
                chosen_title = str(matched_win.get_name() or "")
                break
            if active_win is not None:
                chosen_root = active_win
                chosen_app_name = chosen_app_name or aname
                chosen_pid = chosen_pid if chosen_pid > 0 else apid
                chosen_title = str(active_win.get_name() or "")
                break
            if fallback_root is None and (target_pid is not None or n_wins > 0):
                first_w = app.get_child_at_index(0) if n_wins > 0 else None
                fallback_root = first_w or app
                fallback_app = aname
                fallback_pid = apid
                fallback_title = str(first_w.get_name() or "") if first_w is not None else ""

        if chosen_root is None and fallback_root is not None:
            chosen_root = fallback_root
            chosen_app_name = chosen_app_name or fallback_app
            chosen_pid = chosen_pid if chosen_pid > 0 else fallback_pid
            chosen_title = chosen_title or fallback_title

        if chosen_root is None:
            return {
                "unavailable": False,
                "app": chosen_app_name or "Desktop",
                "pid": chosen_pid,
                "windowTitle": chosen_title,
                "elements": [],
            }

        elements: list[dict] = []
        node_map: dict[str, object] = {}
        visited: set[int] = set()
        max_nodes = 450
        max_depth = 25

        def walk(node, parent_id: str | None, depth: int, path_id: str) -> None:
            if node is None or len(elements) >= max_nodes or depth > max_depth:
                return
            key = id(node)
            if key in visited:
                return
            visited.add(key)

            try:
                ifaces = set(node.get_interfaces() or [])
            except Exception:
                ifaces = set()

            try:
                role = node.get_role()
                role_code = int(role)
                role_name = str(node.get_role_name() or "")
            except Exception:
                role_code = 0
                role_name = "unknown"

            try:
                states = [str(s.value_nick) for s in node.get_state_set().get_states()]
            except Exception:
                states = []

            is_pw = self._is_secure_atspi_node(node, role_code, role_name, states)
            name = str(node.get_name() or "")
            desc = ""
            try:
                desc = str(node.get_description() or "")
            except Exception:
                desc = ""

            bounds = {"x": 0, "y": 0, "width": 0, "height": 0}
            if "Component" in ifaces:
                try:
                    ext = Atspi.Component.get_extents(node, Atspi.CoordType.SCREEN)
                    bounds = {
                        "x": int(ext.x),
                        "y": int(ext.y),
                        "width": int(ext.width),
                        "height": int(ext.height),
                    }
                except Exception:
                    pass

            actions: list[str] = []
            if not is_pw and "Action" in ifaces:
                try:
                    na = int(Atspi.Action.get_n_actions(node))
                    for ai in range(na):
                        an = str(Atspi.Action.get_action_name(node, ai) or "").lower()
                        if an in ("click", "press", "activate"):
                            if "press" not in actions:
                                actions.append("press")
                        elif an == "toggle":
                            if "toggle" not in actions:
                                actions.append("toggle")
                        elif an == "expand or contract":
                            if "expand" not in actions:
                                actions.append("expand")
                except Exception:
                    pass

            value: str | None = None
            if not is_pw:
                if "Text" in ifaces or "EditableText" in ifaces:
                    try:
                        cnt = int(Atspi.Text.get_character_count(node))
                        if cnt > 0:
                            value = str(Atspi.Text.get_text(node, 0, min(cnt, 500)))
                    except Exception:
                        value = None
                if value is None and "Value" in ifaces:
                    try:
                        value = str(Atspi.Value.get_current_value(node))
                    except Exception:
                        value = None

            if "EditableText" in ifaces and not is_pw and "type" not in actions:
                actions.append("type")

            mapped_role = self._map_atspi_role(role_code, role_name)
            enabled = ("enabled" in states) and ("sensitive" in states if "sensitive" in states else True)
            if not states:
                enabled = True
            focused = "focused" in states
            visible = ("visible" in states) or ("showing" in states) or (bounds["width"] > 0 and bounds["height"] > 0)
            actionable = len(actions) > 0 or mapped_role in (
                "button", "toggle_button", "check_box", "radio_button",
                "textfield", "entry", "combo_box", "menu_item", "link", "tab", "slider",
            )

            try:
                child_count = int(node.get_child_count())
            except Exception:
                child_count = 0

            node_id = path_id
            node_map[node_id] = node

            el = {
                "ref": len(elements) + 1,
                "nodeId": node_id,
                **({"parentId": parent_id} if parent_id is not None else {}),
                "role": mapped_role,
                "roleCode": role_code,
                "name": name,
                **({"value": value} if value is not None else {}),
                **({"description": desc} if desc else {}),
                "bounds": bounds,
                "enabled": bool(enabled),
                "focused": bool(focused),
                "visible": bool(visible),
                "actionable": bool(actionable),
                **({"isPassword": True} if is_pw else {}),
                **({"actions": actions} if actions else {}),
                "childrenCount": child_count,
                "states": states,
            }
            elements.append(el)

            # Never traverse children of password/secure widgets
            if is_pw:
                return

            for ci in range(child_count):
                if len(elements) >= max_nodes:
                    break
                try:
                    ch = node.get_child_at_index(ci)
                except Exception:
                    ch = None
                if ch is not None:
                    walk(ch, node_id, depth + 1, f"{path_id}.{ci}")

        walk(chosen_root, None, 0, "0")
        self._cache_ax_nodes(table_id, node_map)

        return {
            "unavailable": False,
            "app": chosen_app_name or "Desktop",
            "pid": chosen_pid,
            "windowTitle": chosen_title,
            "elements": elements,
        }

    def ax_action(self, params: dict) -> dict:
        pump_events()
        kind = params.get("kind")
        table_id = str(params.get("tableId") or "")
        node_id = str(params.get("nodeId") or "")
        ax_only = bool(params.get("axOnly"))

        node = self.ax_node_cache.get(table_id, {}).get(node_id)
        if node is None:
            return {"ok": False, "errorCode": "stale_target", "error": "AX node is no longer cached"}

        try:
            role = node.get_role()
            role_code = int(role)
            role_name = str(node.get_role_name() or "")
            states = [str(s.value_nick) for s in node.get_state_set().get_states()]
        except Exception:
            return {"ok": False, "errorCode": "stale_target", "error": "AX node became invalid"}

        if self._is_secure_atspi_node(node, role_code, role_name, states):
            return {"ok": False, "errorCode": "secure_element_blocked", "error": "Secure element interaction blocked"}

        if states and ("enabled" not in states):
            return {"ok": False, "errorCode": "element_disabled", "error": "Target AX element is disabled"}

        try:
            ifaces = set(node.get_interfaces() or [])
        except Exception:
            ifaces = set()

        if kind == "ax_focus":
            if "Component" in ifaces:
                ok = bool(Atspi.Component.grab_focus(node))
                if ok:
                    pump_events()
                    return {"ok": True}
            if ax_only:
                return {"ok": False, "errorCode": "ax_focus_failed", "error": "AT-SPI grab_focus failed"}
            return {"ok": False, "errorCode": "ax_focus_failed", "error": "Target lacks Component focus support"}

        if kind == "ax_press":
            if "Action" in ifaces:
                na = int(Atspi.Action.get_n_actions(node))
                best_idx = 0 if na > 0 else -1
                for ai in range(na):
                    an = str(Atspi.Action.get_action_name(node, ai) or "").lower()
                    if an in ("click", "press", "activate", "toggle"):
                        best_idx = ai
                        break
                if best_idx >= 0 and bool(Atspi.Action.do_action(node, best_idx)):
                    pump_events()
                    return {"ok": True}
            if ax_only:
                return {"ok": False, "errorCode": "ax_focus_failed", "error": "AT-SPI Action.do_action failed"}
            return {"ok": False, "errorCode": "ax_focus_failed", "error": "Target has no invokable AT-SPI action"}

        if kind == "ax_type":
            text = str(params.get("text") or "")
            clear_first = bool(params.get("clearFirst"))
            submit = bool(params.get("submit"))
            focused_ok = False
            if "Component" in ifaces:
                focused_ok = bool(Atspi.Component.grab_focus(node))
            if "EditableText" in ifaces:
                if clear_first:
                    ok = bool(Atspi.EditableText.set_text_contents(node, text))
                else:
                    existing = ""
                    if "Text" in ifaces:
                        cnt = int(Atspi.Text.get_character_count(node))
                        if cnt > 0:
                            existing = str(Atspi.Text.get_text(node, 0, cnt))
                    ok = bool(Atspi.EditableText.set_text_contents(node, existing + text))
                if ok:
                    pump_events()
                    if submit:
                        self.hid_press_key({"key": "Return", "modifiers": [], "repeat": 1})
                    return {"ok": True}
            if ax_only:
                return {"ok": False, "errorCode": "ax_focus_failed", "error": "AT-SPI EditableText failed"}
            if not focused_ok:
                return {"ok": False, "errorCode": "ax_focus_failed", "error": "Could not focus element for typing"}
            self.hid_type_text({"text": text, "clearFirst": clear_first, "submit": submit})
            return {"ok": True}

        return {"ok": False, "errorCode": "unsupported_action", "error": f"Unknown AX action {kind}"}

    # -----------------------------------------------------------------------------------------------------------------
    # HID Input (XTEST + XGetKeyboardMapping + spare keycode Unicode + CLI fallback)
    # -----------------------------------------------------------------------------------------------------------------

    def _x11_lookup_keysym(self, keysym: int) -> tuple[int, int]:
        """Return (keycode, modifiers_col) where col bit 0=Shift, bit 1=ISO_Level3_Shift."""
        if not self.x11 or not self.dpy or keysym == 0:
            return 0, 0
        min_kc = ctypes.c_int(0)
        max_kc = ctypes.c_int(0)
        self.x11.XDisplayKeycodes(self.dpy, ctypes.byref(min_kc), ctypes.byref(max_kc))
        kpk = ctypes.c_int(0)
        count = max_kc.value - min_kc.value + 1
        mapping = self.x11.XGetKeyboardMapping(self.dpy, min_kc.value, count, ctypes.byref(kpk))
        if not mapping:
            return 0, 0
        try:
            cols = int(kpk.value)
            for col in range(min(4, cols)):
                for i in range(count):
                    sym = int(mapping[i * cols + col])
                    if sym == keysym:
                        return min_kc.value + i, col
            return 0, 0
        finally:
            self.x11.XFree(mapping)

    def _x11_find_spare_keycode(self) -> int:
        if not self.x11 or not self.dpy:
            return 0
        min_kc = ctypes.c_int(0)
        max_kc = ctypes.c_int(0)
        self.x11.XDisplayKeycodes(self.dpy, ctypes.byref(min_kc), ctypes.byref(max_kc))
        kpk = ctypes.c_int(0)
        count = max_kc.value - min_kc.value + 1
        mapping = self.x11.XGetKeyboardMapping(self.dpy, min_kc.value, count, ctypes.byref(kpk))
        if not mapping:
            return 0
        try:
            cols = int(kpk.value)
            for i in range(count - 1, -1, -1):
                if all(int(mapping[i * cols + c]) == 0 for c in range(cols)):
                    return min_kc.value + i
            return 0
        finally:
            self.x11.XFree(mapping)

    def _x11_resolve_keysym(self, key_name: str) -> int:
        if not self.x11:
            return 0
        if key_name in _KEY_NAME_ALIASES:
            canonical = _KEY_NAME_ALIASES[key_name]
        else:
            trimmed = key_name.strip()
            canonical = _KEY_NAME_ALIASES.get(trimmed.lower(), trimmed)
        if len(canonical) == 1:
            cp = ord(canonical)
            if 0x20 <= cp <= 0x7E:
                return cp
            sym = self.x11.XStringToKeysym(f"U{cp:04X}".encode("ascii"))
            if sym:
                return int(sym)
            return 0x01000000 | cp
        sym = self.x11.XStringToKeysym(canonical.encode("utf-8"))
        if sym:
            return int(sym)
        if len(key_name) == 1:
            cp = ord(key_name)
            return 0x01000000 | cp
        return 0

    def _x11_send_keycode(self, kc: int, down: bool) -> None:
        if self.xtst and self.dpy and kc > 0:
            self.xtst.XTestFakeKeyEvent(self.dpy, kc, 1 if down else 0, 0)

    def _x11_press_keysym(self, keysym: int) -> bool:
        if not self.x11 or not self.xtst or not self.dpy or keysym == 0:
            return False
        kc, col = self._x11_lookup_keysym(keysym)
        shift_kc = int(self.x11.XKeysymToKeycode(self.dpy, self.x11.XStringToKeysym(b"Shift_L")))
        altgr_kc = int(self.x11.XKeysymToKeycode(self.dpy, self.x11.XStringToKeysym(b"ISO_Level3_Shift")))
        if kc > 0:
            need_shift = (col & 1) != 0 and shift_kc > 0
            need_altgr = (col & 2) != 0 and altgr_kc > 0
            if need_shift:
                self._x11_send_keycode(shift_kc, True)
            if need_altgr:
                self._x11_send_keycode(altgr_kc, True)
            self._x11_send_keycode(kc, True)
            self._x11_send_keycode(kc, False)
            if need_altgr:
                self._x11_send_keycode(altgr_kc, False)
            if need_shift:
                self._x11_send_keycode(shift_kc, False)
            self.x11.XSync(self.dpy, False)
            return True

        spare = self._x11_find_spare_keycode()
        if spare <= 0:
            return False
        syms = (ctypes.c_ulong * 2)(keysym, keysym)
        self.x11.XChangeKeyboardMapping(self.dpy, spare, 2, syms, 1)
        self.x11.XSync(self.dpy, False)
        time.sleep(0.02)
        self._x11_send_keycode(spare, True)
        self._x11_send_keycode(spare, False)
        self.x11.XSync(self.dpy, False)
        time.sleep(0.008)
        empty = (ctypes.c_ulong * 2)(0, 0)
        self.x11.XChangeKeyboardMapping(self.dpy, spare, 2, empty, 1)
        self.x11.XSync(self.dpy, False)
        return True

    def _btn_num(self, name: str) -> int:
        if name == "right":
            return 3
        if name == "middle":
            return 2
        return 1

    def hid_move(self, params: dict) -> dict:
        x = int(round(params["x"]))
        y = int(round(params["y"]))
        if self.xtst and self.dpy:
            self.xtst.XTestFakeMotionEvent(self.dpy, -1, x, y, 0)
            self.x11.XSync(self.dpy, False)
            return {"ok": True}
        if shutil.which("xdotool"):
            subprocess.check_call(["xdotool", "mousemove", str(x), str(y)], stderr=subprocess.DEVNULL, timeout=2.0)
            return {"ok": True}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "No pointer driver available"}

    def hid_click(self, params: dict) -> dict:
        x = params.get("x")
        y = params.get("y")
        btn = self._btn_num(str(params.get("button") or "left"))
        count = max(1, min(3, int(params.get("count") or 1)))
        mods = [str(m) for m in (params.get("modifiers") or [])]

        if self.xtst and self.dpy:
            mod_kcs: list[int] = []
            for m in mods:
                msym = self._x11_resolve_keysym(_MODIFIER_KEYSYMS.get(m.lower(), m))
                mkc = int(self.x11.XKeysymToKeycode(self.dpy, msym)) if msym else 0
                if mkc > 0:
                    mod_kcs.append(mkc)
                    self._x11_send_keycode(mkc, True)
            if x is not None and y is not None:
                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)
            for i in range(count):
                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)
                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)
                if i + 1 < count:
                    time.sleep(0.03)
            for mkc in reversed(mod_kcs):
                self._x11_send_keycode(mkc, False)
            self.x11.XSync(self.dpy, False)
            return {"ok": True}

        if shutil.which("xdotool"):
            if x is not None and y is not None:
                subprocess.check_call(["xdotool", "mousemove", str(int(round(x))), str(int(round(y)))], stderr=subprocess.DEVNULL, timeout=2.0)
            subprocess.check_call(["xdotool", "click", "--repeat", str(count), str(btn)], stderr=subprocess.DEVNULL, timeout=2.0)
            return {"ok": True}

        return {"ok": False, "errorCode": "hid_unavailable", "error": "No pointer driver available"}

    def hid_hold_mouse(self, params: dict) -> dict:
        x = params.get("x")
        y = params.get("y")
        btn = self._btn_num(str(params.get("button") or "left"))
        if self.xtst and self.dpy:
            if x is not None and y is not None:
                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)
            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)
            self.x11.XSync(self.dpy, False)
            self.held_buttons.add(btn)
            return {"ok": True}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "No pointer driver available"}

    def hid_release_mouse(self, params: dict) -> dict:
        x = params.get("x")
        y = params.get("y")
        btn = self._btn_num(str(params.get("button") or "left"))
        if self.xtst and self.dpy:
            if x is not None and y is not None:
                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)
            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)
            self.x11.XSync(self.dpy, False)
            self.held_buttons.discard(btn)
            return {"ok": True}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "No pointer driver available"}

    def hid_drag(self, params: dict) -> dict:
        fx = float(params["fromX"])
        fy = float(params["fromY"])
        tx = float(params["toX"])
        ty = float(params["toY"])
        btn = self._btn_num(str(params.get("button") or "left"))
        steps = max(2, min(60, int(params.get("steps") or 10)))
        dur_ms = max(0, int(params.get("durationMs") or 120))
        step_sleep = (dur_ms / 1000.0) / steps if dur_ms > 0 else 0.0

        if self.xtst and self.dpy:
            self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(fx)), int(round(fy)), 0)
            self.x11.XSync(self.dpy, False)
            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)
            self.held_buttons.add(btn)
            self.x11.XSync(self.dpy, False)
            for i in range(1, steps + 1):
                t = i / float(steps)
                cx = int(round(fx + (tx - fx) * t))
                cy = int(round(fy + (ty - fy) * t))
                self.xtst.XTestFakeMotionEvent(self.dpy, -1, cx, cy, 0)
                self.x11.XSync(self.dpy, False)
                if step_sleep > 0:
                    time.sleep(step_sleep)
            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)
            self.held_buttons.discard(btn)
            self.x11.XSync(self.dpy, False)
            return {"ok": True}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "No pointer driver available"}

    def hid_scroll(self, params: dict) -> dict:
        x = params.get("x")
        y = params.get("y")
        dx = int(round(params.get("dx") or 0))
        dy = int(round(params.get("dy") or 0))
        clicks = max(1, int(params.get("clicks") or 1))
        if self.xtst and self.dpy:
            if x is not None and y is not None:
                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)
            if dy != 0:
                btn = 5 if dy > 0 else 4
                cnt = abs(dy) * clicks
                for _ in range(min(cnt, 50)):
                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)
                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)
            if dx != 0:
                btn = 7 if dx > 0 else 6
                cnt = abs(dx) * clicks
                for _ in range(min(cnt, 50)):
                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)
                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)
            self.x11.XSync(self.dpy, False)
            return {"ok": True}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "No pointer driver available"}

    def hid_press_key(self, params: dict) -> dict:
        key = str(params.get("key") or "")
        mods = [str(m) for m in (params.get("modifiers") or [])]
        repeat = max(1, min(100, int(params.get("repeat") or 1)))
        if self.x11 and self.xtst and self.dpy:
            ksym = self._x11_resolve_keysym(key)
            if not ksym:
                return {"ok": False, "errorCode": "invalid_key", "error": f"Unknown or unsupported key: {key}"}
            mod_kcs: list[int] = []
            for m in mods:
                msym = self._x11_resolve_keysym(_MODIFIER_KEYSYMS.get(m.lower(), m))
                mkc = int(self.x11.XKeysymToKeycode(self.dpy, msym)) if msym else 0
                if not msym or mkc <= 0:
                    for prev_mkc in reversed(mod_kcs):
                        self._x11_send_keycode(prev_mkc, False)
                    if mod_kcs:
                        self.x11.XSync(self.dpy, False)
                    return {"ok": False, "errorCode": "invalid_key", "error": f"Unknown or unsupported modifier: {m}"}
                mod_kcs.append(mkc)
                self._x11_send_keycode(mkc, True)
            pressed_ok = True
            for _ in range(repeat):
                if not self._x11_press_keysym(ksym):
                    pressed_ok = False
                    break
            for mkc in reversed(mod_kcs):
                self._x11_send_keycode(mkc, False)
            self.x11.XSync(self.dpy, False)
            if not pressed_ok:
                return {"ok": False, "errorCode": "invalid_key", "error": f"Unknown or unsupported key: {key}"}
            return {"ok": True}
        if shutil.which("wtype"):
            subprocess.check_call(["wtype", "-k", key], stderr=subprocess.DEVNULL, timeout=2.0)
            return {"ok": True}
        if shutil.which("xdotool"):
            subprocess.check_call(["xdotool", "key", key], stderr=subprocess.DEVNULL, timeout=2.0)
            return {"ok": True}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "No keyboard driver available"}

    def hid_hold_key(self, params: dict) -> dict:
        key = str(params.get("key") or "")
        if self.x11 and self.xtst and self.dpy:
            ksym = self._x11_resolve_keysym(key)
            if not ksym:
                return {"ok": False, "errorCode": "invalid_key", "error": f"Unknown or unsupported key: {key}"}
            kc, _ = self._x11_lookup_keysym(ksym)
            if kc <= 0:
                kc = int(self.x11.XKeysymToKeycode(self.dpy, ksym))
            if kc > 0:
                self._x11_send_keycode(kc, True)
                self.x11.XSync(self.dpy, False)
                if key not in self.held_keys:
                    self.held_keys.append(key)
                return {"ok": True}
            return {"ok": False, "errorCode": "invalid_key", "error": f"Unknown or unsupported key: {key}"}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "Unable to hold key"}

    def hid_release_key(self, params: dict) -> dict:
        key = str(params.get("key") or "")
        if self.x11 and self.xtst and self.dpy:
            ksym = self._x11_resolve_keysym(key)
            if not ksym:
                return {"ok": False, "errorCode": "invalid_key", "error": f"Unknown or unsupported key: {key}"}
            kc, _ = self._x11_lookup_keysym(ksym)
            if kc <= 0:
                kc = int(self.x11.XKeysymToKeycode(self.dpy, ksym))
            if kc > 0:
                self._x11_send_keycode(kc, False)
                self.x11.XSync(self.dpy, False)
                if key in self.held_keys:
                    self.held_keys.remove(key)
                return {"ok": True}
            return {"ok": False, "errorCode": "invalid_key", "error": f"Unknown or unsupported key: {key}"}
        return {"ok": False, "errorCode": "hid_unavailable", "error": "Unable to release key"}

    def hid_type_text(self, params: dict) -> dict:
        text = str(params.get("text") or "")
        clear_first = bool(params.get("clearFirst"))
        paste_fast = bool(params.get("pasteFastPath"))
        submit = bool(params.get("submit"))

        if clear_first:
            self.hid_press_key({"key": "a", "modifiers": ["ctrl"], "repeat": 1})
            self.hid_press_key({"key": "BackSpace", "modifiers": [], "repeat": 1})

        if paste_fast and len(text) > 64:
            prev_clip = None
            try:
                prev = self.clipboard_read({"kind": "text"})
                if prev.get("kind") == "text":
                    prev_clip = prev.get("text")
            except Exception:
                prev_clip = None
            try:
                self.clipboard_write({"kind": "text", "text": text})
                time.sleep(0.02)
                self.hid_press_key({"key": "v", "modifiers": ["ctrl"], "repeat": 1})
                time.sleep(0.03)
                if submit:
                    self.hid_press_key({"key": "Return", "modifiers": [], "repeat": 1})
                return {"ok": True}
            finally:
                if prev_clip is not None:
                    try:
                        self.clipboard_write({"kind": "text", "text": prev_clip})
                    except Exception:
                        pass

        if self.x11 and self.xtst and self.dpy:
            for ch in text:
                if ch == "\n":
                    self._x11_press_keysym(self._x11_resolve_keysym("Return"))
                elif ch == "\t":
                    self._x11_press_keysym(self._x11_resolve_keysym("Tab"))
                else:
                    self._x11_press_keysym(self._x11_resolve_keysym(ch))
            if submit:
                self._x11_press_keysym(self._x11_resolve_keysym("Return"))
            if text or submit:
                time.sleep(min(0.08, 0.025 + 0.002 * len(text)))
            return {"ok": True}

        if shutil.which("wtype"):
            subprocess.check_call(["wtype", text], stderr=subprocess.DEVNULL, timeout=5.0)
            if submit:
                subprocess.check_call(["wtype", "-k", "Return"], stderr=subprocess.DEVNULL, timeout=2.0)
            return {"ok": True}

        return {"ok": False, "errorCode": "hid_unavailable", "error": "No keyboard driver available"}

    def hid_release_all(self, params: dict) -> dict:
        drag_origin = params.get("dragOrigin")
        extra_buttons = params.get("buttons") or []
        extra_keys = [str(k) for k in (params.get("keys") or [])]
        if self.x11 and self.xtst and self.dpy:
            # Query active pointer button mask via XQueryPointer
            root = self.x11.XDefaultRootWindow(self.dpy)
            rr = ctypes.c_ulong(0)
            cr = ctypes.c_ulong(0)
            rx = ctypes.c_int(0)
            ry = ctypes.c_int(0)
            wx = ctypes.c_int(0)
            wy = ctypes.c_int(0)
            mask = ctypes.c_uint(0)
            self.x11.XQueryPointer(
                self.dpy, root, ctypes.byref(rr), ctypes.byref(cr),
                ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask),
            )
            btn_bits = {1: 1 << 8, 2: 1 << 9, 3: 1 << 10}
            active_btns = set(self.held_buttons)
            for b_name in extra_buttons:
                active_btns.add(self._btn_num(str(b_name)))
            for b, bit in btn_bits.items():
                if mask.value & bit:
                    active_btns.add(b)

            if active_btns and isinstance(drag_origin, dict):
                ox = int(round(float(drag_origin["x"])))
                oy = int(round(float(drag_origin["y"])))
                self.xtst.XTestFakeMotionEvent(self.dpy, -1, ox, oy, 0)
                self.x11.XSync(self.dpy, False)

            for b in sorted(active_btns):
                self.xtst.XTestFakeButtonEvent(self.dpy, b, 0, 0)
            self.held_buttons.clear()

            # Release tracked keys in reverse order
            all_keys = list(self.held_keys)
            for k in extra_keys:
                if k not in all_keys:
                    all_keys.append(k)
            for k in reversed(all_keys):
                ksym = self._x11_resolve_keysym(k)
                kc, _ = self._x11_lookup_keysym(ksym)
                if kc <= 0:
                    kc = int(self.x11.XKeysymToKeycode(self.dpy, ksym))
                if kc > 0:
                    self._x11_send_keycode(kc, False)
            self.held_keys.clear()

            # Release any currently held X11 keycodes from XQueryKeymap
            keymap = (ctypes.c_char * 32)()
            self.x11.XQueryKeymap(self.dpy, keymap)
            for byte_idx in range(32):
                bval = int.from_bytes(keymap[byte_idx], "little")
                if bval == 0:
                    continue
                for bit in range(8):
                    if bval & (1 << bit):
                        kc = byte_idx * 8 + bit
                        if kc >= 8:
                            self._x11_send_keycode(kc, False)

            # Explicitly ensure standard modifiers are released
            for mod in ("Shift_L", "Shift_R", "Control_L", "Control_R", "Alt_L", "Alt_R", "Super_L", "Super_R"):
                msym = self.x11.XStringToKeysym(mod.encode("ascii"))
                mkc = int(self.x11.XKeysymToKeycode(self.dpy, msym)) if msym else 0
                if mkc > 0:
                    self._x11_send_keycode(mkc, False)

            self.x11.XSync(self.dpy, False)
            return {"ok": True}

        return {"ok": True}

    # -----------------------------------------------------------------------------------------------------------------
    # Clipboard
    # -----------------------------------------------------------------------------------------------------------------

    def clipboard_read(self, params: dict) -> dict:
        kind = str(params.get("kind") or "auto")
        pump_events()
        if self.gtk_ok and Gtk is not None and Gdk is not None:
            cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
            if kind == "image" or kind == "auto":
                try:
                    pb = cb.wait_for_image()
                    pump_events()
                except Exception:
                    pb = None
                if pb is not None and (kind == "image" or not cb.wait_is_text_available()):
                    ok, png_bytes = pb.save_to_bufferv("png", [], [])
                    if ok:
                        return {
                            "kind": "image",
                            "imageBase64": base64.b64encode(bytes(png_bytes)).decode("ascii"),
                            "mimeType": "image/png",
                            "width": int(pb.get_width()),
                            "height": int(pb.get_height()),
                        }
            if kind == "text" or kind == "auto":
                try:
                    txt = cb.wait_for_text()
                    pump_events()
                except Exception:
                    txt = None
                if txt is not None:
                    return {"kind": "text", "text": str(txt)}
            if kind == "auto":
                try:
                    pb = cb.wait_for_image()
                    pump_events()
                except Exception:
                    pb = None
                if pb is not None:
                    ok, png_bytes = pb.save_to_bufferv("png", [], [])
                    if ok:
                        return {
                            "kind": "image",
                            "imageBase64": base64.b64encode(bytes(png_bytes)).decode("ascii"),
                            "mimeType": "image/png",
                            "width": int(pb.get_width()),
                            "height": int(pb.get_height()),
                        }
            return {"kind": "empty"}

        if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wl-paste"):
            if kind == "image":
                raw = subprocess.check_output(["wl-paste", "-n", "-t", "image/png"], stderr=subprocess.DEVNULL, timeout=2.0)
                return {"kind": "image", "imageBase64": base64.b64encode(raw).decode("ascii"), "mimeType": "image/png"}
            txt = subprocess.check_output(["wl-paste", "-n"], stderr=subprocess.DEVNULL, text=True, timeout=2.0)
            return {"kind": "text", "text": txt}

        if shutil.which("xclip"):
            if kind == "image":
                raw = subprocess.check_output(["xclip", "-o", "-selection", "clipboard", "-t", "image/png"], stderr=subprocess.DEVNULL, timeout=2.0)
                return {"kind": "image", "imageBase64": base64.b64encode(raw).decode("ascii"), "mimeType": "image/png"}
            txt = subprocess.check_output(["xclip", "-o", "-selection", "clipboard"], stderr=subprocess.DEVNULL, text=True, timeout=2.0)
            return {"kind": "text", "text": txt}

        return {"kind": "empty"}

    def clipboard_write(self, params: dict) -> dict:
        kind = str(params.get("kind") or "")
        pump_events()
        if self.gtk_ok and Gtk is not None and Gdk is not None:
            cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
            if kind == "text":
                text = str(params.get("text") or "")
                cb.set_text(text, -1)
                cb.store()
                pump_events()
                return {"ok": True}
            if kind == "image" and GdkPixbuf is not None:
                raw = base64.b64decode(str(params.get("imageBase64") or ""))
                loader = GdkPixbuf.PixbufLoader.new_with_type("png")
                loader.write(raw)
                loader.close()
                pb = loader.get_pixbuf()
                if pb is None:
                    return {"ok": False}
                cb.set_image(pb)
                cb.store()
                pump_events()
                return {"ok": True}
            return {"ok": False}

        if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wl-copy"):
            if kind == "text":
                subprocess.run(["wl-copy"], input=str(params.get("text") or ""), text=True, check=True, timeout=2.0)
                return {"ok": True}
            if kind == "image":
                raw = base64.b64decode(str(params.get("imageBase64") or ""))
                subprocess.run(["wl-copy", "-t", "image/png"], input=raw, check=True, timeout=2.0)
                return {"ok": True}

        if shutil.which("xclip"):
            if kind == "text":
                subprocess.run(["xclip", "-i", "-selection", "clipboard"], input=str(params.get("text") or ""), text=True, check=True, timeout=2.0)
                return {"ok": True}
            if kind == "image":
                raw = base64.b64decode(str(params.get("imageBase64") or ""))
                subprocess.run(["xclip", "-i", "-selection", "clipboard", "-t", "image/png"], input=raw, check=True, timeout=2.0)
                return {"ok": True}

        return {"ok": False}

    # -----------------------------------------------------------------------------------------------------------------
    # Request Dispatch
    # -----------------------------------------------------------------------------------------------------------------

    def handle_request(self, req: dict) -> dict:
        op = req.get("op")
        params = req.get("params") or {}
        if op == "capabilities":
            return self.capabilities()
        if op == "list_displays":
            return {"displays": self.list_displays()}
        if op == "observe_screen":
            return self.observe_screen(params)
        if op == "list_windows":
            return {"windows": self.list_windows()}
        if op == "manage_window":
            return self.manage_window(params)
        if op == "query_ax":
            return self.query_ax(params)
        if op == "ax_action":
            return self.ax_action(params)
        if op == "hid_move":
            return self.hid_move(params)
        if op == "hid_click":
            return self.hid_click(params)
        if op == "hid_hold_mouse":
            return self.hid_hold_mouse(params)
        if op == "hid_release_mouse":
            return self.hid_release_mouse(params)
        if op == "hid_drag":
            return self.hid_drag(params)
        if op == "hid_scroll":
            return self.hid_scroll(params)
        if op == "hid_press_key":
            return self.hid_press_key(params)
        if op == "hid_hold_key":
            return self.hid_hold_key(params)
        if op == "hid_release_key":
            return self.hid_release_key(params)
        if op == "hid_type_text":
            return self.hid_type_text(params)
        if op == "hid_release_all":
            return self.hid_release_all(params)
        if op == "clipboard_read":
            return self.clipboard_read(params)
        if op == "clipboard_write":
            return self.clipboard_write(params)
        if op == "ping":
            return {"pong": True}
        raise ValueError(f"Unknown worker operation: {op}")


def main() -> None:
    worker = LinuxWorker()
    write_ndjson({"ready": True, "capabilities": worker.capabilities(refresh_atspi=False)})

    def process_line(raw_line: str) -> bool:
        stripped = raw_line.strip()
        if not stripped:
            return True
        req_id = None
        try:
            req = json.loads(stripped)
            req_id = req.get("id")
            if req.get("op") == "shutdown":
                write_ndjson({"id": req_id, "ok": True, "result": {"shutdown": True}})
                return False
            res = worker.handle_request(req)
            write_ndjson({"id": req_id, "ok": True, "result": res})
        except Exception as exc:
            write_ndjson({
                "id": req_id,
                "ok": False,
                "error": {
                    "code": "worker_error",
                    "message": str(exc),
                    "detail": traceback.format_exc(limit=4),
                },
            })
        return True

    if GLib is not None:
        loop = GLib.MainLoop()
        stdin_fd = sys.stdin.fileno()
        buf = bytearray()

        def on_stdin(_fd, condition) -> bool:
            if condition & GLib.IO_IN:
                try:
                    chunk = os.read(stdin_fd, 65536)
                except BlockingIOError:
                    return True
                except Exception:
                    loop.quit()
                    return False
                if not chunk:
                    loop.quit()
                    return False
                buf.extend(chunk)
                while True:
                    nl = buf.find(b"\n")
                    if nl < 0:
                        break
                    line_bytes = bytes(buf[:nl])
                    del buf[:nl + 1]
                    if not process_line(line_bytes.decode("utf-8", "replace")):
                        loop.quit()
                        return False
            if condition & (GLib.IO_HUP | GLib.IO_ERR):
                loop.quit()
                return False
            return True

        GLib.io_add_watch(stdin_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)
        try:
            loop.run()
        finally:
            worker.close()
    else:
        try:
            for line in sys.stdin:
                if not process_line(line):
                    break
        finally:
            worker.close()


if __name__ == "__main__":
    main()

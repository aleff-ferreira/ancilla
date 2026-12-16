import { createHash } from "node:crypto";
import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../../assistant/secrets.js";
import {
  PerceptionError,
  buildAxSnapshot,
  decodePng,
  filterSecureAxTree,
  formatAxTable,
  frameToGlobal,
  isAxElementActionable,
  isPasswordOrSecureElement,
  norm1000RectToFrame,
  norm1000ToAxis,
  norm1000ToFrame,
  normalizeAxRole,
} from "../perception.js";
import type {
  AxElement,
  AxElementSummary,
  AxQueryOptions,
  AxSnapshot,
  BackendActionResult,
  ClipboardContent,
  ClipboardWriteInput,
  CoordSpace,
  DisplayInfo,
  EnvInfo,
  GpuInfo,
  GuiAction,
  MachineBackend,
  MachineBackendCapabilities,
  MouseButton,
  ObserveScreenOptions,
  Point,
  ProcessBind,
  ProcessFilter,
  ProcessInfo,
  Rect,
  ScreenObservation,
  SystemInfo,
  WindowCommand,
  WindowInfo,
  WindowSummary,
} from "../types.js";

const execFileAsync = promisify(nodeExecFile);

export const EMBEDDED_LINUX_WORKER_PY: string = "#!/usr/bin/env python3\n\"\"\"Persistent Linux GUI/AX/HID/Clipboard worker speaking NDJSON over stdio.\"\"\"\n\nfrom __future__ import annotations\n\nimport base64\nimport ctypes\nimport ctypes.util\nimport io\nimport json\nimport os\nimport re\nimport shutil\nimport socket\nimport subprocess\nimport sys\nimport tempfile\nimport threading\nimport time\nimport traceback\nimport warnings\n\nwarnings.filterwarnings(\"ignore\", category=DeprecationWarning)\n\n# Preserve original stdout exclusively for NDJSON responses; route any stray C/GLib/Python prints to stderr.\n_PROTO_FD = os.dup(1)\n_PROTO_OUT = os.fdopen(_PROTO_FD, \"w\", encoding=\"utf-8\", buffering=1)\nos.dup2(2, 1)\nsys.stdout = sys.stderr\n_WRITE_LOCK = threading.Lock()\n\n\ndef write_ndjson(payload: dict) -> None:\n    line = json.dumps(payload, ensure_ascii=False, separators=(\",\", \":\")) + \"\\n\"\n    with _WRITE_LOCK:\n        _PROTO_OUT.write(line)\n        _PROTO_OUT.flush()\n\n\n# PyGI version pinning before any gi.repository imports.\ngi = None\nGLib = None\nGio = None\nGdk = None\nGtk = None\nGdkPixbuf = None\nGdkX11 = None\nWnck = None\nAtspi = None\nImage = None\n\ntry:\n    import gi as _gi  # type: ignore\n    gi = _gi\nexcept Exception:\n    gi = None\n\nif gi is not None:\n    try:\n        from gi.repository import GLib as _GLib, Gio as _Gio  # type: ignore\n        GLib = _GLib\n        Gio = _Gio\n    except Exception:\n        GLib = None\n        Gio = None\n\n    for _mod, _ver in ((\"Gdk\", \"3.0\"), (\"Gtk\", \"3.0\"), (\"GdkPixbuf\", \"2.0\"), (\"GdkX11\", \"3.0\")):\n        try:\n            gi.require_version(_mod, _ver)\n        except Exception:\n            pass\n    try:\n        from gi.repository import Gdk as _Gdk, Gtk as _Gtk, GdkPixbuf as _GdkPixbuf  # type: ignore\n        Gdk = _Gdk\n        Gtk = _Gtk\n        GdkPixbuf = _GdkPixbuf\n    except Exception:\n        Gdk = None\n        Gtk = None\n        GdkPixbuf = None\n\n    try:\n        from gi.repository import GdkX11 as _GdkX11  # type: ignore\n        GdkX11 = _GdkX11\n    except Exception:\n        GdkX11 = None\n\n    try:\n        gi.require_version(\"Wnck\", \"3.0\")\n        from gi.repository import Wnck as _Wnck  # type: ignore\n        Wnck = _Wnck\n    except Exception:\n        Wnck = None\n\n    try:\n        gi.require_version(\"Atspi\", \"2.0\")\n        from gi.repository import Atspi as _Atspi  # type: ignore\n        Atspi = _Atspi\n    except Exception:\n        Atspi = None\n\ntry:\n    from PIL import Image as _PILImage  # type: ignore\n    Image = _PILImage\nexcept Exception:\n    Image = None\n\n\ndef pump_events(max_iters: int = 32) -> None:\n    if GLib is None:\n        return\n    try:\n        ctx = GLib.MainContext.default()\n        iters = 0\n        while iters < max_iters and ctx.pending():\n            ctx.iteration(False)\n            iters += 1\n    except Exception:\n        pass\n\n\n# =====================================================================================================================\n# X11 / XTEST ctypes bindings\n# =====================================================================================================================\n\nclass _XWindowAttributes(ctypes.Structure):\n    _fields_ = [\n        (\"x\", ctypes.c_int),\n        (\"y\", ctypes.c_int),\n        (\"width\", ctypes.c_int),\n        (\"height\", ctypes.c_int),\n        (\"border_width\", ctypes.c_int),\n        (\"depth\", ctypes.c_int),\n        (\"visual\", ctypes.c_void_p),\n        (\"root\", ctypes.c_ulong),\n        (\"c_class\", ctypes.c_int),\n        (\"bit_gravity\", ctypes.c_int),\n        (\"win_gravity\", ctypes.c_int),\n        (\"backing_store\", ctypes.c_int),\n        (\"backing_planes\", ctypes.c_ulong),\n        (\"backing_pixel\", ctypes.c_ulong),\n        (\"save_under\", ctypes.c_int),\n        (\"colormap\", ctypes.c_ulong),\n        (\"map_installed\", ctypes.c_int),\n        (\"map_state\", ctypes.c_int),\n        (\"all_event_masks\", ctypes.c_long),\n        (\"your_event_mask\", ctypes.c_long),\n        (\"do_not_propagate_mask\", ctypes.c_long),\n        (\"override_redirect\", ctypes.c_int),\n        (\"screen\", ctypes.c_void_p),\n    ]\n\n\nclass _XClientMessageData(ctypes.Union):\n    _fields_ = [\n        (\"b\", ctypes.c_char * 20),\n        (\"s\", ctypes.c_short * 10),\n        (\"l\", ctypes.c_long * 5),\n    ]\n\n\nclass _XClientMessageEvent(ctypes.Structure):\n    _fields_ = [\n        (\"type\", ctypes.c_int),\n        (\"serial\", ctypes.c_ulong),\n        (\"send_event\", ctypes.c_int),\n        (\"display\", ctypes.c_void_p),\n        (\"window\", ctypes.c_ulong),\n        (\"message_type\", ctypes.c_ulong),\n        (\"format\", ctypes.c_int),\n        (\"data\", _XClientMessageData),\n    ]\n\n\n_LIBX11 = None\n_LIBXTST = None\n\n\ndef _load_x_libs():\n    global _LIBX11, _LIBXTST\n    if _LIBX11 is not None:\n        return _LIBX11, _LIBXTST\n    x11_name = ctypes.util.find_library(\"X11\") or \"libX11.so.6\"\n    xtst_name = ctypes.util.find_library(\"Xtst\") or \"libXtst.so.6\"\n    try:\n        x11 = ctypes.CDLL(x11_name)\n        x11.XOpenDisplay.argtypes = [ctypes.c_char_p]\n        x11.XOpenDisplay.restype = ctypes.c_void_p\n        x11.XCloseDisplay.argtypes = [ctypes.c_void_p]\n        x11.XCloseDisplay.restype = ctypes.c_int\n        x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]\n        x11.XDefaultRootWindow.restype = ctypes.c_ulong\n        x11.XFlush.argtypes = [ctypes.c_void_p]\n        x11.XFlush.restype = ctypes.c_int\n        x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]\n        x11.XSync.restype = ctypes.c_int\n        x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]\n        x11.XInternAtom.restype = ctypes.c_ulong\n        x11.XGetWindowProperty.argtypes = [\n            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long,\n            ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),\n            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte)),\n        ]\n        x11.XGetWindowProperty.restype = ctypes.c_int\n        x11.XFree.argtypes = [ctypes.c_void_p]\n        x11.XFree.restype = ctypes.c_int\n        x11.XQueryTree.argtypes = [\n            ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),\n            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)),\n            ctypes.POINTER(ctypes.c_uint),\n        ]\n        x11.XQueryTree.restype = ctypes.c_int\n        x11.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(_XWindowAttributes)]\n        x11.XGetWindowAttributes.restype = ctypes.c_int\n        x11.XTranslateCoordinates.argtypes = [\n            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,\n            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),\n        ]\n        x11.XTranslateCoordinates.restype = ctypes.c_int\n        x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]\n        x11.XSendEvent.restype = ctypes.c_int\n        x11.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]\n        x11.XSetInputFocus.restype = ctypes.c_int\n        x11.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]\n        x11.XRaiseWindow.restype = ctypes.c_int\n        x11.XMoveResizeWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint]\n        x11.XMoveResizeWindow.restype = ctypes.c_int\n        x11.XIconifyWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]\n        x11.XIconifyWindow.restype = ctypes.c_int\n        x11.XDefaultScreen.argtypes = [ctypes.c_void_p]\n        x11.XDefaultScreen.restype = ctypes.c_int\n        x11.XStringToKeysym.argtypes = [ctypes.c_char_p]\n        x11.XStringToKeysym.restype = ctypes.c_ulong\n        x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]\n        x11.XKeysymToKeycode.restype = ctypes.c_ubyte\n        x11.XDisplayKeycodes.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]\n        x11.XDisplayKeycodes.restype = ctypes.c_int\n        x11.XGetKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]\n        x11.XGetKeyboardMapping.restype = ctypes.POINTER(ctypes.c_ulong)\n        x11.XChangeKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]\n        x11.XChangeKeyboardMapping.restype = ctypes.c_int\n        x11.XQueryPointer.argtypes = [\n            ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),\n            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),\n            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_uint),\n        ]\n        x11.XQueryPointer.restype = ctypes.c_int\n        x11.XQueryKeymap.argtypes = [ctypes.c_void_p, ctypes.c_char * 32]\n        x11.XQueryKeymap.restype = ctypes.c_int\n        _LIBX11 = x11\n    except Exception:\n        _LIBX11 = False\n\n    try:\n        xtst = ctypes.CDLL(xtst_name)\n        xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]\n        xtst.XTestFakeMotionEvent.restype = ctypes.c_int\n        xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]\n        xtst.XTestFakeButtonEvent.restype = ctypes.c_int\n        xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]\n        xtst.XTestFakeKeyEvent.restype = ctypes.c_int\n        _LIBXTST = xtst\n    except Exception:\n        _LIBXTST = False\n\n    return _LIBX11, _LIBXTST\n\n\n# =====================================================================================================================\n# AT-SPI Safe Address Discovery & Socket Preflight (prevents SIGTRAP abort)\n# =====================================================================================================================\n\ndef _parse_unix_bus_address(addr: str) -> tuple[str | None, bool]:\n    if not addr:\n        return None, False\n    for part in addr.split(\";\"):\n        if part.startswith(\"unix:\"):\n            kv = part[5:]\n            for item in kv.split(\",\"):\n                if item.startswith(\"path=\"):\n                    return item[5:], False\n                if item.startswith(\"abstract=\"):\n                    return \"\\0\" + item[9:], True\n    return None, False\n\n\ndef _test_unix_socket(target: str) -> bool:\n    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n    sock.settimeout(0.8)\n    try:\n        sock.connect(target)\n        return True\n    except Exception:\n        return False\n    finally:\n        try:\n            sock.close()\n        except Exception:\n            pass\n\n\ndef resolve_atspi_bus() -> tuple[bool, str | None, str | None]:\n    if Atspi is None:\n        return False, None, \"atspi_gi_missing\"\n\n    candidates: list[str] = []\n    env_addr = os.environ.get(\"AT_SPI_BUS_ADDRESS\", \"\").strip()\n    if env_addr:\n        candidates.append(env_addr)\n\n    if Gio is not None:\n        try:\n            conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)\n            res = conn.call_sync(\n                \"org.a11y.Bus\",\n                \"/org/a11y/bus\",\n                \"org.a11y.Bus\",\n                \"GetAddress\",\n                None,\n                GLib.VariantType.new(\"(s)\"),\n                Gio.DBusCallFlags.NONE,\n                1000,\n                None,\n            )\n            if res is not None:\n                dbus_addr = res.unpack()[0]\n                if dbus_addr and dbus_addr not in candidates:\n                    candidates.append(dbus_addr)\n        except Exception:\n            pass\n\n    if shutil.which(\"gdbus\"):\n        try:\n            out = subprocess.check_output(\n                [\n                    \"gdbus\", \"call\", \"--session\", \"--dest\", \"org.a11y.Bus\",\n                    \"--object-path\", \"/org/a11y/bus\", \"--method\", \"org.a11y.Bus.GetAddress\",\n                ],\n                stderr=subprocess.DEVNULL,\n                text=True,\n                timeout=1.5,\n            ).strip()\n            m = re.search(r\"'([^']+)'\", out)\n            if m and m.group(1) not in candidates:\n                candidates.append(m.group(1))\n        except Exception:\n            pass\n\n    if shutil.which(\"xprop\") and os.environ.get(\"DISPLAY\"):\n        try:\n            out = subprocess.check_output(\n                [\"xprop\", \"-root\", \"AT_SPI_BUS\"],\n                stderr=subprocess.DEVNULL,\n                text=True,\n                timeout=1.0,\n            ).strip()\n            m = re.search(r'\"([^\"]+)\"', out)\n            if m and m.group(1) not in candidates:\n                candidates.append(m.group(1))\n        except Exception:\n            pass\n\n    for cand in candidates:\n        sock_path, _is_abs = _parse_unix_bus_address(cand)\n        if sock_path and _test_unix_socket(sock_path):\n            os.environ[\"AT_SPI_BUS_ADDRESS\"] = cand\n            return True, cand, None\n\n    return False, None, \"atspi_bus_unavailable\"\n\n\n# =====================================================================================================================\n# Key mapping & HID\n# =====================================================================================================================\n\n_KEY_NAME_ALIASES = {\n    \"return\": \"Return\",\n    \"enter\": \"Return\",\n    \"tab\": \"Tab\",\n    \"escape\": \"Escape\",\n    \"esc\": \"Escape\",\n    \"backspace\": \"BackSpace\",\n    \"delete\": \"Delete\",\n    \"del\": \"Delete\",\n    \"forwarddelete\": \"Delete\",\n    \"insert\": \"Insert\",\n    \"ins\": \"Insert\",\n    \"home\": \"Home\",\n    \"end\": \"End\",\n    \"pageup\": \"Page_Up\",\n    \"page_up\": \"Page_Up\",\n    \"pgup\": \"Page_Up\",\n    \"pagedown\": \"Page_Down\",\n    \"page_down\": \"Page_Down\",\n    \"pgdn\": \"Page_Down\",\n    \"up\": \"Up\",\n    \"arrowup\": \"Up\",\n    \"down\": \"Down\",\n    \"arrowdown\": \"Down\",\n    \"left\": \"Left\",\n    \"arrowleft\": \"Left\",\n    \"right\": \"Right\",\n    \"arrowright\": \"Right\",\n    \"space\": \"space\",\n    \" \": \"space\",\n    \"ctrl\": \"Control_L\",\n    \"control\": \"Control_L\",\n    \"control_l\": \"Control_L\",\n    \"control_r\": \"Control_R\",\n    \"lctrl\": \"Control_L\",\n    \"rctrl\": \"Control_R\",\n    \"shift\": \"Shift_L\",\n    \"shift_l\": \"Shift_L\",\n    \"shift_r\": \"Shift_R\",\n    \"lshift\": \"Shift_L\",\n    \"rshift\": \"Shift_R\",\n    \"alt\": \"Alt_L\",\n    \"option\": \"Alt_L\",\n    \"alt_l\": \"Alt_L\",\n    \"alt_r\": \"Alt_R\",\n    \"lalt\": \"Alt_L\",\n    \"ralt\": \"Alt_R\",\n    \"meta\": \"Super_L\",\n    \"super\": \"Super_L\",\n    \"win\": \"Super_L\",\n    \"cmd\": \"Super_L\",\n    \"command\": \"Super_L\",\n    \"super_l\": \"Super_L\",\n    \"super_r\": \"Super_R\",\n    \"capslock\": \"Caps_Lock\",\n    \"caps_lock\": \"Caps_Lock\",\n    \"numlock\": \"Num_Lock\",\n    \"num_lock\": \"Num_Lock\",\n    \"scrolllock\": \"Scroll_Lock\",\n    \"scroll_lock\": \"Scroll_Lock\",\n    \"printscreen\": \"Print\",\n    \"print_screen\": \"Print\",\n    \"print\": \"Print\",\n    \"pause\": \"Pause\",\n    \"menu\": \"Menu\",\n    \"f1\": \"F1\", \"f2\": \"F2\", \"f3\": \"F3\", \"f4\": \"F4\",\n    \"f5\": \"F5\", \"f6\": \"F6\", \"f7\": \"F7\", \"f8\": \"F8\",\n    \"f9\": \"F9\", \"f10\": \"F10\", \"f11\": \"F11\", \"f12\": \"F12\",\n    \"f13\": \"F13\", \"f14\": \"F14\", \"f15\": \"F15\", \"f16\": \"F16\",\n    \"f17\": \"F17\", \"f18\": \"F18\", \"f19\": \"F19\", \"f20\": \"F20\",\n    \"f21\": \"F21\", \"f22\": \"F22\", \"f23\": \"F23\", \"f24\": \"F24\",\n}\n\n_MODIFIER_KEYSYMS = {\n    \"ctrl\": \"Control_L\",\n    \"control\": \"Control_L\",\n    \"shift\": \"Shift_L\",\n    \"alt\": \"Alt_L\",\n    \"option\": \"Alt_L\",\n    \"meta\": \"Super_L\",\n    \"super\": \"Super_L\",\n    \"win\": \"Super_L\",\n    \"cmd\": \"Super_L\",\n    \"command\": \"Super_L\",\n}\n\n\nclass LinuxWorker:\n    def __init__(self) -> None:\n        self.dpy = None\n        self.gtk_ok = False\n        if Gtk is not None and Gdk is not None and (os.environ.get(\"DISPLAY\") or os.environ.get(\"WAYLAND_DISPLAY\")):\n            try:\n                self.gtk_ok = bool(Gtk.init_check([])[0])\n            except Exception:\n                self.gtk_ok = False\n\n        x11, xtst = _load_x_libs()\n        self.x11 = x11 if x11 else None\n        self.xtst = xtst if xtst else None\n        if self.x11 and os.environ.get(\"DISPLAY\"):\n            try:\n                disp = os.environ.get(\"DISPLAY\", \"\").encode(\"utf-8\")\n                self.dpy = self.x11.XOpenDisplay(disp if disp else None)\n            except Exception:\n                self.dpy = None\n\n        self._configure_atspi_timeout()\n        self.atspi_ok, self.atspi_addr, self.atspi_reason = resolve_atspi_bus()\n        self.held_buttons: set[int] = set()\n        self.held_keys: list[str] = []\n        self.ax_node_cache: dict[str, dict[str, object]] = {}\n        self.ax_table_order: list[str] = []\n        self._proc_btime: float | None = None\n        self._clk_tck: float = float(os.sysconf(\"SC_CLK_TCK\"))\n\n    def close(self) -> None:\n        if self.x11 and self.dpy:\n            try:\n                self.x11.XCloseDisplay(self.dpy)\n            except Exception:\n                pass\n            self.dpy = None\n\n    def _configure_atspi_timeout(self) -> None:\n        if Atspi is not None and hasattr(Atspi, \"set_timeout\"):\n            try:\n                Atspi.set_timeout(5000, 5000)\n            except Exception:\n                pass\n\n    def _ensure_atspi(self) -> bool:\n        if not self.atspi_ok:\n            self.atspi_ok, self.atspi_addr, self.atspi_reason = resolve_atspi_bus()\n        if self.atspi_ok:\n            self._configure_atspi_timeout()\n        return self.atspi_ok\n\n    def _display_server(self) -> str:\n        if os.environ.get(\"WAYLAND_DISPLAY\"):\n            return \"wayland\"\n        return \"x11\"\n\n    def capabilities(self, refresh_atspi: bool = True) -> dict:\n        if refresh_atspi and not self.atspi_ok:\n            self._ensure_atspi()\n        has_display = bool(os.environ.get(\"DISPLAY\") or os.environ.get(\"WAYLAND_DISPLAY\"))\n        has_xtest = bool(self.dpy and self.xtst)\n        has_cli_hid = bool(shutil.which(\"xdotool\") or shutil.which(\"ydotool\") or shutil.which(\"wtype\"))\n        has_cap = bool(\n            (self.gtk_ok and Gdk is not None)\n            or shutil.which(\"grim\")\n            or shutil.which(\"scrot\")\n            or shutil.which(\"ffmpeg\")\n        )\n        has_clip = bool(\n            (self.gtk_ok and Gtk is not None)\n            or shutil.which(\"wl-copy\")\n            or shutil.which(\"xclip\")\n            or shutil.which(\"xsel\")\n        )\n        has_win = bool(\n            (self.gtk_ok and Wnck is not None)\n            or self.dpy\n            or shutil.which(\"wmctrl\")\n        )\n        reasons: list[str] = []\n        if not has_display:\n            reasons.append(\"no_display_server\")\n        if not self.atspi_ok and self.atspi_reason:\n            reasons.append(self.atspi_reason)\n        if not has_xtest and not has_cli_hid:\n            reasons.append(\"hid_unavailable\")\n        if not has_cap:\n            reasons.append(\"screen_capture_unavailable\")\n        if not has_clip:\n            reasons.append(\"clipboard_unavailable\")\n        if not has_win:\n            reasons.append(\"window_manager_unavailable\")\n        displays = self._safe_list_displays()\n        return {\n            \"ax\": bool(self.atspi_ok),\n            \"hid\": bool(has_xtest or has_cli_hid),\n            \"screenCapture\": bool(has_cap),\n            \"clipboard\": bool(has_clip),\n            \"windowManage\": bool(has_win),\n            \"multiDisplay\": len(displays) > 1,\n            \"displayServer\": self._display_server(),\n            \"degradedReasons\": reasons,\n        }\n\n    def _safe_list_displays(self) -> list[dict]:\n        try:\n            return self.list_displays()\n        except Exception:\n            return []\n\n    def _server_time(self) -> int:\n        if GdkX11 is not None and Gdk is not None:\n            try:\n                root = Gdk.get_default_root_window()\n                if root is not None:\n                    return int(GdkX11.x11_get_server_time(root))\n            except Exception:\n                pass\n        return 0\n\n    def _proc_start_time_ms(self, pid: int) -> int | None:\n        if pid <= 0:\n            return None\n        try:\n            if self._proc_btime is None:\n                with open(\"/proc/stat\", \"r\", encoding=\"utf-8\") as f:\n                    for line in f:\n                        if line.startswith(\"btime \"):\n                            self._proc_btime = float(line.split()[1])\n                            break\n            if self._proc_btime is None:\n                return None\n            with open(f\"/proc/{pid}/stat\", \"r\", encoding=\"utf-8\") as f:\n                raw = f.read()\n            rp = raw.rfind(\")\")\n            if rp < 0:\n                return None\n            fields = raw[rp + 2:].split()\n            if len(fields) <= 19:\n                return None\n            start_ticks = float(fields[19])\n            return int(round((self._proc_btime + start_ticks / self._clk_tck) * 1000.0))\n        except Exception:\n            return None\n\n    # -----------------------------------------------------------------------------------------------------------------\n    # Displays\n    # -----------------------------------------------------------------------------------------------------------------\n\n    def list_displays(self) -> list[dict]:\n        pump_events()\n        displays: list[dict] = []\n        if self.gtk_ok and Gdk is not None:\n            disp = Gdk.Display.get_default()\n            if disp is not None:\n                n = disp.get_n_monitors()\n                for i in range(n):\n                    mon = disp.get_monitor(i)\n                    geom = mon.get_geometry()\n                    wa = mon.get_workarea()\n                    scale = max(1, int(mon.get_scale_factor()))\n                    w_mm = int(mon.get_width_mm())\n                    px_w = int(geom.width) * scale\n                    px_h = int(geom.height) * scale\n                    dpi = round(px_w / (w_mm / 25.4)) if w_mm > 0 else round(96 * scale)\n                    name = mon.get_model() or mon.get_manufacturer() or f\"Display-{i}\"\n                    displays.append({\n                        \"id\": f\"display-{i}\",\n                        \"name\": str(name),\n                        \"primary\": bool(mon.is_primary()) if hasattr(mon, \"is_primary\") else (i == 0),\n                        \"bounds\": {\"x\": int(geom.x), \"y\": int(geom.y), \"width\": int(geom.width), \"height\": int(geom.height)},\n                        \"workArea\": {\"x\": int(wa.x), \"y\": int(wa.y), \"width\": int(wa.width), \"height\": int(wa.height)},\n                        \"scaleFactor\": scale,\n                        \"width\": px_w,\n                        \"height\": px_h,\n                        \"dpi\": dpi,\n                    })\n                if displays:\n                    if not any(d[\"primary\"] for d in displays):\n                        displays[0][\"primary\"] = True\n                    return displays\n\n        if shutil.which(\"xrandr\") and os.environ.get(\"DISPLAY\"):\n            try:\n                out = subprocess.check_output([\"xrandr\", \"--query\"], stderr=subprocess.DEVNULL, text=True, timeout=3.0)\n                idx = 0\n                for line in out.splitlines():\n                    if \" connected\" not in line:\n                        continue\n                    m = re.search(r\"(\\d+)x(\\d+)\\+(-?\\d+)\\+(-?\\d+)\", line)\n                    if not m:\n                        continue\n                    w, h, x, y = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))\n                    mm = re.search(r\"(\\d+)mm x (\\d+)mm\", line)\n                    w_mm = int(mm.group(1)) if mm else 0\n                    dpi = round(w / (w_mm / 25.4)) if w_mm > 0 else 96\n                    name = line.split()[0]\n                    displays.append({\n                        \"id\": f\"display-{idx}\",\n                        \"name\": name,\n                        \"primary\": (\" primary \" in line) or idx == 0,\n                        \"bounds\": {\"x\": x, \"y\": y, \"width\": w, \"height\": h},\n                        \"workArea\": {\"x\": x, \"y\": y, \"width\": w, \"height\": h},\n                        \"scaleFactor\": 1,\n                        \"width\": w,\n                        \"height\": h,\n                        \"dpi\": dpi,\n                    })\n                    idx += 1\n                if displays:\n                    if not any(d[\"primary\"] for d in displays):\n                        displays[0][\"primary\"] = True\n                    return displays\n            except Exception:\n                pass\n\n        raise RuntimeError(\"No active displays available\")\n\n    # -----------------------------------------------------------------------------------------------------------------\n    # Screen capture\n    # -----------------------------------------------------------------------------------------------------------------\n\n    def _pixbuf_to_pil(self, pb) -> \"PIL.Image.Image\":\n        if Image is None:\n            raise RuntimeError(\"PIL is required for screen encoding\")\n        w = int(pb.get_width())\n        h = int(pb.get_height())\n        rowstride = int(pb.get_rowstride())\n        has_alpha = bool(pb.get_has_alpha())\n        n_ch = int(pb.get_n_channels())\n        pixels = pb.get_pixels()\n        mode = \"RGBA\" if (has_alpha or n_ch == 4) else \"RGB\"\n        img = Image.frombuffer(mode, (w, h), pixels, \"raw\", mode, rowstride, 1)\n        return img.convert(\"RGBA\")\n\n    def observe_screen(self, params: dict) -> dict:\n        pump_events()\n        x = int(params[\"x\"])\n        y = int(params[\"y\"])\n        w = int(params[\"width\"])\n        h = int(params[\"height\"])\n        fmt = str(params.get(\"format\") or \"png\")\n        quality = max(1, min(100, int(params.get(\"quality\") or 80)))\n        max_width = params.get(\"maxWidth\")\n        include_image = params.get(\"includeImage\", True) is not False\n\n        img = None\n        if self.gtk_ok and Gdk is not None:\n            root = Gdk.get_default_root_window()\n            if root is not None:\n                pb = Gdk.pixbuf_get_from_window(root, x, y, w, h)\n                if pb is not None:\n                    img = self._pixbuf_to_pil(pb)\n\n        if img is None and os.environ.get(\"WAYLAND_DISPLAY\") and shutil.which(\"grim\") and Image is not None:\n            geom_arg = f\"{x},{y} {w}x{h}\"\n            png_bytes = subprocess.check_output([\"grim\", \"-g\", geom_arg, \"-\"], stderr=subprocess.DEVNULL, timeout=5.0)\n            img = Image.open(io.BytesIO(png_bytes)).convert(\"RGBA\")\n\n        if img is None and shutil.which(\"scrot\") and os.environ.get(\"DISPLAY\") and Image is not None:\n            tmp_file = tempfile.NamedTemporaryFile(prefix=\"ancilla-scrot-\", suffix=\".png\", delete=False)\n            tmp_path = tmp_file.name\n            tmp_file.close()\n            try:\n                os.chmod(tmp_path, 0o600)\n                subprocess.check_call([\"scrot\", \"-a\", f\"{x},{y},{w},{h}\", \"-o\", tmp_path], stderr=subprocess.DEVNULL, timeout=5.0)\n                img = Image.open(tmp_path).convert(\"RGBA\")\n            finally:\n                try:\n                    os.unlink(tmp_path)\n                except Exception:\n                    pass\n\n        if img is None and shutil.which(\"ffmpeg\") and os.environ.get(\"DISPLAY\") and Image is not None:\n            disp = os.environ.get(\"DISPLAY\", \":0\")\n            png_bytes = subprocess.check_output(\n                [\n                    \"ffmpeg\", \"-y\", \"-f\", \"x11grab\", \"-video_size\", f\"{w}x{h}\",\n                    \"-i\", f\"{disp}+{x},{y}\", \"-frames:v\", \"1\", \"-f\", \"image2pipe\", \"-vcodec\", \"png\", \"-\",\n                ],\n                stderr=subprocess.DEVNULL,\n                timeout=6.0,\n            )\n            img = Image.open(io.BytesIO(png_bytes)).convert(\"RGBA\")\n\n        if img is None:\n            raise RuntimeError(\"Unable to capture screen via Gdk, grim, scrot, or ffmpeg\")\n\n        if max_width is not None and int(max_width) > 0 and img.width > int(max_width):\n            target_w = int(max_width)\n            target_h = max(1, int(round(img.height * (target_w / float(img.width)))))\n            img = img.resize((target_w, target_h), Image.Resampling.BILINEAR)\n\n        out_w, out_h = img.size\n        if not include_image:\n            return {\"width\": out_w, \"height\": out_h, \"bufferBase64\": \"\", \"mimeType\": \"image/png\"}\n\n        if fmt == \"raw\":\n            raw_bytes = img.tobytes(\"raw\", \"RGBA\")\n            return {\n                \"width\": out_w,\n                \"height\": out_h,\n                \"bufferBase64\": base64.b64encode(raw_bytes).decode(\"ascii\"),\n                \"mimeType\": \"application/octet-stream\",\n            }\n        if fmt == \"jpeg\":\n            buf = io.BytesIO()\n            img.convert(\"RGB\").save(buf, format=\"JPEG\", quality=quality)\n            return {\n                \"width\": out_w,\n                \"height\": out_h,\n                \"bufferBase64\": base64.b64encode(buf.getvalue()).decode(\"ascii\"),\n                \"mimeType\": \"image/jpeg\",\n            }\n\n        buf = io.BytesIO()\n        img.save(buf, format=\"PNG\", compress_level=1)\n        return {\n            \"width\": out_w,\n            \"height\": out_h,\n            \"bufferBase64\": base64.b64encode(buf.getvalue()).decode(\"ascii\"),\n            \"mimeType\": \"image/png\",\n        }\n\n    # -----------------------------------------------------------------------------------------------------------------\n    # Window enumeration & management\n    # -----------------------------------------------------------------------------------------------------------------\n\n    def _x11_get_prop_bytes(self, xid: int, atom_name: str, prop_type: int = 0) -> tuple[bytes | None, int]:\n        if not self.x11 or not self.dpy:\n            return None, 0\n        atom = self.x11.XInternAtom(self.dpy, atom_name.encode(\"ascii\"), False)\n        if not atom:\n            return None, 0\n        actual_type = ctypes.c_ulong(0)\n        actual_fmt = ctypes.c_int(0)\n        nitems = ctypes.c_ulong(0)\n        bytes_after = ctypes.c_ulong(0)\n        prop = ctypes.POINTER(ctypes.c_ubyte)()\n        rc = self.x11.XGetWindowProperty(\n            self.dpy, xid, atom, 0, 65536, False, prop_type,\n            ctypes.byref(actual_type), ctypes.byref(actual_fmt),\n            ctypes.byref(nitems), ctypes.byref(bytes_after), ctypes.byref(prop),\n        )\n        if rc != 0 or not prop:\n            return None, 0\n        try:\n            fmt = int(actual_fmt.value)\n            cnt = int(nitems.value)\n            if fmt == 8:\n                sz = cnt\n            elif fmt == 16:\n                sz = cnt * 2\n            elif fmt == 32:\n                sz = cnt * ctypes.sizeof(ctypes.c_long)\n            else:\n                sz = 0\n            data = ctypes.string_at(prop, sz) if sz > 0 else b\"\"\n            return data, fmt\n        finally:\n            self.x11.XFree(prop)\n\n    def _x11_get_ulong_list(self, xid: int, atom_name: str) -> list[int]:\n        data, fmt = self._x11_get_prop_bytes(xid, atom_name)\n        if not data or fmt != 32:\n            return []\n        stride = ctypes.sizeof(ctypes.c_long)\n        res = []\n        for i in range(0, len(data) - stride + 1, stride):\n            res.append(int.from_bytes(data[i:i + stride], sys.byteorder, signed=False))\n        return res\n\n    def _x11_get_atom_names(self, xid: int, atom_name: str) -> list[str]:\n        if not self.x11 or not self.dpy:\n            return []\n        vals = self._x11_get_ulong_list(xid, atom_name)\n        names: list[str] = []\n        self.x11.XGetAtomName.argtypes = [ctypes.c_void_p, ctypes.c_ulong]\n        self.x11.XGetAtomName.restype = ctypes.c_void_p\n        for a in vals:\n            if not a:\n                continue\n            ptr = self.x11.XGetAtomName(self.dpy, a)\n            if ptr:\n                try:\n                    names.append(ctypes.cast(ptr, ctypes.c_char_p).value.decode(\"utf-8\", \"replace\"))\n                finally:\n                    self.x11.XFree(ptr)\n        return names\n\n    def _x11_get_text_prop(self, xid: int, atom_name: str) -> str:\n        data, _ = self._x11_get_prop_bytes(xid, atom_name)\n        if not data:\n            return \"\"\n        return data.split(b\"\\x00\", 1)[0].decode(\"utf-8\", \"replace\")\n\n    def _x11_get_wm_class(self, xid: int) -> str:\n        data, _ = self._x11_get_prop_bytes(xid, \"WM_CLASS\")\n        if not data:\n            return \"\"\n        parts = [p.decode(\"utf-8\", \"replace\") for p in data.split(b\"\\x00\") if p]\n        return parts[-1] if parts else \"\"\n\n    def _x11_window_bounds(self, xid: int) -> dict | None:\n        if not self.x11 or not self.dpy:\n            return None\n        attr = _XWindowAttributes()\n        if self.x11.XGetWindowAttributes(self.dpy, xid, ctypes.byref(attr)) == 0:\n            return None\n        root = self.x11.XDefaultRootWindow(self.dpy)\n        rx = ctypes.c_int(0)\n        ry = ctypes.c_int(0)\n        child = ctypes.c_ulong(0)\n        self.x11.XTranslateCoordinates(self.dpy, xid, root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child))\n        return {\n            \"x\": int(rx.value),\n            \"y\": int(ry.value),\n            \"width\": int(attr.width),\n            \"height\": int(attr.height),\n            \"viewable\": attr.map_state == 2,\n            \"override_redirect\": bool(attr.override_redirect),\n        }\n\n    def _assign_display_id(self, bounds: dict, displays: list[dict]) -> tuple[str | None, int | None]:\n        cx = bounds[\"x\"] + bounds[\"width\"] / 2.0\n        cy = bounds[\"y\"] + bounds[\"height\"] / 2.0\n        for idx, d in enumerate(displays):\n            b = d[\"bounds\"]\n            if b[\"x\"] <= cx < b[\"x\"] + b[\"width\"] and b[\"y\"] <= cy < b[\"y\"] + b[\"height\"]:\n                return d[\"id\"], idx\n        if displays:\n            return displays[0][\"id\"], 0\n        return None, None\n\n    def list_windows(self) -> list[dict]:\n        pump_events()\n        displays = self._safe_list_displays()\n        windows: list[dict] = []\n\n        if self.gtk_ok and Wnck is not None:\n            try:\n                scr = Wnck.Screen.get_default()\n                if scr is not None:\n                    scr.force_update()\n                    pump_events()\n                    active = scr.get_active_window()\n                    active_xid = int(active.get_xid()) if active is not None else 0\n                    for w in scr.get_windows():\n                        wtype = w.get_window_type()\n                        if wtype in (Wnck.WindowType.DESKTOP, Wnck.WindowType.DOCK):\n                            continue\n                        xid = int(w.get_xid())\n                        gx, gy, gw, gh = w.get_geometry()\n                        if gw <= 0 or gh <= 0:\n                            continue\n                        pid = int(w.get_pid() or 0)\n                        app_obj = w.get_application()\n                        app_name = (app_obj.get_name() if app_obj is not None else \"\") or \"\"\n                        title = w.get_name() or \"\"\n                        bounds = {\"x\": int(gx), \"y\": int(gy), \"width\": int(gw), \"height\": int(gh)}\n                        disp_id, mon_idx = self._assign_display_id(bounds, displays)\n                        minimized = bool(w.is_minimized())\n                        start_time = self._proc_start_time_ms(pid)\n                        win_obj = {\n                            \"id\": f\"0x{xid:08x}\",\n                            \"title\": str(title),\n                            \"appName\": str(app_name or title),\n                            \"pid\": pid,\n                            \"bounds\": bounds,\n                            \"displayId\": disp_id,\n                            \"monitorIndex\": mon_idx,\n                            \"focused\": bool(w.is_active()) or (active_xid != 0 and xid == active_xid),\n                            \"minimized\": minimized,\n                            \"maximized\": bool(w.is_maximized()),\n                            \"visible\": not minimized,\n                        }\n                        if start_time is not None:\n                            win_obj[\"startTime\"] = start_time\n                        windows.append(win_obj)\n            except Exception:\n                windows = []\n\n        if not windows and self.x11 and self.dpy:\n            root = self.x11.XDefaultRootWindow(self.dpy)\n            active_list = self._x11_get_ulong_list(root, \"_NET_ACTIVE_WINDOW\")\n            active_xid = active_list[0] if active_list else 0\n            client_xids = self._x11_get_ulong_list(root, \"_NET_CLIENT_LIST\")\n            if not client_xids:\n                r_ret = ctypes.c_ulong(0)\n                p_ret = ctypes.c_ulong(0)\n                children = ctypes.POINTER(ctypes.c_ulong)()\n                n_children = ctypes.c_uint(0)\n                if self.x11.XQueryTree(\n                    self.dpy, root, ctypes.byref(r_ret), ctypes.byref(p_ret),\n                    ctypes.byref(children), ctypes.byref(n_children),\n                ) != 0 and children:\n                    try:\n                        client_xids = [int(children[i]) for i in range(int(n_children.value))]\n                    finally:\n                        self.x11.XFree(children)\n\n            for xid in client_xids:\n                b = self._x11_window_bounds(xid)\n                if not b or b[\"width\"] <= 0 or b[\"height\"] <= 0:\n                    continue\n                if b[\"override_redirect\"] and not b[\"viewable\"]:\n                    continue\n                states = self._x11_get_atom_names(xid, \"_NET_WM_STATE\")\n                wtypes = self._x11_get_atom_names(xid, \"_NET_WM_WINDOW_TYPE\")\n                if any(t.endswith(\"_DESKTOP\") or t.endswith(\"_DOCK\") for t in wtypes):\n                    continue\n                title = self._x11_get_text_prop(xid, \"_NET_WM_NAME\") or self._x11_get_text_prop(xid, \"WM_NAME\")\n                app_name = self._x11_get_wm_class(xid) or title\n                if not title and not app_name and not b[\"viewable\"]:\n                    continue\n                pid_list = self._x11_get_ulong_list(xid, \"_NET_WM_PID\")\n                pid = int(pid_list[0]) if pid_list else 0\n                minimized = \"_NET_WM_STATE_HIDDEN\" in states\n                maximized = (\n                    \"_NET_WM_STATE_MAXIMIZED_VERT\" in states and \"_NET_WM_STATE_MAXIMIZED_HORZ\" in states\n                )\n                bounds = {\"x\": b[\"x\"], \"y\": b[\"y\"], \"width\": b[\"width\"], \"height\": b[\"height\"]}\n                disp_id, mon_idx = self._assign_display_id(bounds, displays)\n                start_time = self._proc_start_time_ms(pid)\n                win_obj = {\n                    \"id\": f\"0x{xid:08x}\",\n                    \"title\": title,\n                    \"appName\": app_name,\n                    \"pid\": pid,\n                    \"bounds\": bounds,\n                    \"displayId\": disp_id,\n                    \"monitorIndex\": mon_idx,\n                    \"focused\": (active_xid != 0 and xid == active_xid),\n                    \"minimized\": minimized,\n                    \"maximized\": maximized,\n                    \"visible\": bool(b[\"viewable\"]) and not minimized,\n                }\n                if start_time is not None:\n                    win_obj[\"startTime\"] = start_time\n                windows.append(win_obj)\n\n        if not windows and shutil.which(\"wmctrl\") and os.environ.get(\"DISPLAY\"):\n            try:\n                out = subprocess.check_output([\"wmctrl\", \"-lpG\"], stderr=subprocess.DEVNULL, text=True, timeout=3.0)\n                for line in out.splitlines():\n                    parts = line.split(None, 7)\n                    if len(parts) < 8:\n                        continue\n                    xid = int(parts[0], 16)\n                    pid = int(parts[2])\n                    bx, by, bw, bh = int(parts[3]), int(parts[4]), int(parts[5]), int(parts[6])\n                    title = parts[7]\n                    bounds = {\"x\": bx, \"y\": by, \"width\": bw, \"height\": bh}\n                    disp_id, mon_idx = self._assign_display_id(bounds, displays)\n                    start_time = self._proc_start_time_ms(pid)\n                    win_obj = {\n                        \"id\": f\"0x{xid:08x}\",\n                        \"title\": title,\n                        \"appName\": title,\n                        \"pid\": pid,\n                        \"bounds\": bounds,\n                        \"displayId\": disp_id,\n                        \"monitorIndex\": mon_idx,\n                        \"focused\": False,\n                        \"minimized\": False,\n                        \"maximized\": False,\n                        \"visible\": True,\n                    }\n                    if start_time is not None:\n                        win_obj[\"startTime\"] = start_time\n                    windows.append(win_obj)\n            except Exception:\n                pass\n\n        return windows\n\n    def _parse_xid(self, win_id: str | None) -> int | None:\n        if not win_id:\n            return None\n        s = str(win_id).strip()\n        try:\n            return int(s, 16) if s.lower().startswith(\"0x\") else int(s, 10)\n        except Exception:\n            return None\n\n    def _send_net_wm_client_msg(self, xid: int, msg_type: str, data_l: list[int]) -> bool:\n        if not self.x11 or not self.dpy:\n            return False\n        root = self.x11.XDefaultRootWindow(self.dpy)\n        atom = self.x11.XInternAtom(self.dpy, msg_type.encode(\"ascii\"), False)\n        ev = _XClientMessageEvent()\n        ev.type = 33  # ClientMessage\n        ev.serial = 0\n        ev.send_event = 1\n        ev.display = self.dpy\n        ev.window = xid\n        ev.message_type = atom\n        ev.format = 32\n        for i in range(min(5, len(data_l))):\n            ev.data.l[i] = int(data_l[i])\n        # SubstructureRedirectMask | SubstructureNotifyMask = (1<<20) | (1<<19)\n        self.x11.XSendEvent(self.dpy, root, False, (1 << 20) | (1 << 19), ctypes.byref(ev))\n        self.x11.XSync(self.dpy, False)\n        return True\n\n    def _find_wnck_window(self, xid: int):\n        if not self.gtk_ok or Wnck is None:\n            return None\n        scr = Wnck.Screen.get_default()\n        if scr is None:\n            return None\n        scr.force_update()\n        pump_events()\n        for w in scr.get_windows():\n            if int(w.get_xid()) == xid:\n                return w\n        return None\n\n    def manage_window(self, params: dict) -> dict:\n        op = params.get(\"op\")\n        wins = self.list_windows()\n        target = None\n        if op == \"focus\":\n            wid = self._parse_xid(params.get(\"windowId\"))\n            pid = params.get(\"pid\")\n            title_q = str(params.get(\"title\") or \"\").lower()\n            app_q = str(params.get(\"appName\") or \"\").lower()\n            for w in wins:\n                wxid = self._parse_xid(w[\"id\"])\n                if wid is not None:\n                    if wxid != wid:\n                        continue\n                    if pid is not None and w[\"pid\"] != int(pid):\n                        continue\n                    if title_q and title_q not in w[\"title\"].lower():\n                        continue\n                    if app_q and app_q not in w[\"appName\"].lower():\n                        continue\n                    target = w\n                    break\n                elif (\n                    (pid is not None or title_q or app_q)\n                    and (pid is None or w[\"pid\"] == int(pid))\n                    and (not title_q or title_q in w[\"title\"].lower())\n                    and (not app_q or app_q in w[\"appName\"].lower())\n                ):\n                    target = w\n                    break\n            if not target:\n                return {\"ok\": False}\n            xid = self._parse_xid(target[\"id\"])\n            assert xid is not None\n            ts = self._server_time()\n            wnck_w = self._find_wnck_window(xid)\n            if wnck_w is not None:\n                if wnck_w.is_minimized():\n                    wnck_w.unminimize(ts)\n                wnck_w.activate(ts)\n                pump_events()\n            if self.x11 and self.dpy:\n                self._send_net_wm_client_msg(xid, \"_NET_ACTIVE_WINDOW\", [1, ts, 0, 0, 0])\n                self.x11.XRaiseWindow(self.dpy, xid)\n                try:\n                    self.x11.XSetInputFocus(self.dpy, xid, 1, 0)\n                except Exception:\n                    pass\n                self.x11.XSync(self.dpy, False)\n            elif shutil.which(\"wmctrl\"):\n                subprocess.call([\"wmctrl\", \"-i\", \"-a\", target[\"id\"]], stderr=subprocess.DEVNULL, timeout=2.0)\n            pump_events()\n            updated = [w for w in self.list_windows() if self._parse_xid(w[\"id\"]) == xid]\n            if updated:\n                updated[0][\"focused\"] = True\n                return updated[0]\n            target[\"focused\"] = True\n            return target\n\n        wid = self._parse_xid(params.get(\"windowId\"))\n        if wid is None:\n            return {\"ok\": False}\n        for w in wins:\n            if self._parse_xid(w[\"id\"]) == wid:\n                target = w\n                break\n        if not target:\n            return {\"ok\": False}\n\n        ts = self._server_time()\n        wnck_w = self._find_wnck_window(wid)\n\n        if op == \"move_resize\":\n            nx = int(round(params[\"x\"]))\n            ny = int(round(params[\"y\"]))\n            nw = max(1, int(round(params[\"width\"])))\n            nh = max(1, int(round(params[\"height\"])))\n            if wnck_w is not None:\n                if wnck_w.is_maximized():\n                    wnck_w.unmaximize()\n                mask = (\n                    Wnck.WindowMoveResizeMask.X\n                    | Wnck.WindowMoveResizeMask.Y\n                    | Wnck.WindowMoveResizeMask.WIDTH\n                    | Wnck.WindowMoveResizeMask.HEIGHT\n                )\n                wnck_w.set_geometry(Wnck.WindowGravity.STATIC, mask, nx, ny, nw, nh)\n                pump_events()\n            if self.x11 and self.dpy:\n                max_h = self.x11.XInternAtom(self.dpy, b\"_NET_WM_STATE_MAXIMIZED_HORZ\", False)\n                max_v = self.x11.XInternAtom(self.dpy, b\"_NET_WM_STATE_MAXIMIZED_VERT\", False)\n                self._send_net_wm_client_msg(wid, \"_NET_WM_STATE\", [0, max_h, max_v, 1, 0])\n                self.x11.XMoveResizeWindow(self.dpy, wid, nx, ny, nw, nh)\n                self.x11.XSync(self.dpy, False)\n            elif shutil.which(\"wmctrl\"):\n                subprocess.call([\"wmctrl\", \"-i\", \"-r\", target[\"id\"], \"-e\", f\"0,{nx},{ny},{nw},{nh}\"], stderr=subprocess.DEVNULL, timeout=2.0)\n            pump_events()\n            updated = [w for w in self.list_windows() if self._parse_xid(w[\"id\"]) == wid]\n            return updated[0] if updated else {**target, \"bounds\": {\"x\": nx, \"y\": ny, \"width\": nw, \"height\": nh}}\n\n        if op == \"state\":\n            state = params.get(\"state\")\n            if state == \"minimize\":\n                if wnck_w is not None:\n                    wnck_w.minimize()\n                elif self.x11 and self.dpy:\n                    scr = self.x11.XDefaultScreen(self.dpy)\n                    self.x11.XIconifyWindow(self.dpy, wid, scr)\n                    self.x11.XSync(self.dpy, False)\n            elif state == \"maximize\":\n                if wnck_w is not None:\n                    wnck_w.maximize()\n                elif self.x11 and self.dpy:\n                    max_h = self.x11.XInternAtom(self.dpy, b\"_NET_WM_STATE_MAXIMIZED_HORZ\", False)\n                    max_v = self.x11.XInternAtom(self.dpy, b\"_NET_WM_STATE_MAXIMIZED_VERT\", False)\n                    self._send_net_wm_client_msg(wid, \"_NET_WM_STATE\", [1, max_h, max_v, 1, 0])\n            elif state == \"restore\":\n                if wnck_w is not None:\n                    if wnck_w.is_minimized():\n                        wnck_w.unminimize(ts)\n                    if wnck_w.is_maximized():\n                        wnck_w.unmaximize()\n                elif self.x11 and self.dpy:\n                    max_h = self.x11.XInternAtom(self.dpy, b\"_NET_WM_STATE_MAXIMIZED_HORZ\", False)\n                    max_v = self.x11.XInternAtom(self.dpy, b\"_NET_WM_STATE_MAXIMIZED_VERT\", False)\n                    self._send_net_wm_client_msg(wid, \"_NET_WM_STATE\", [0, max_h, max_v, 1, 0])\n                    self._send_net_wm_client_msg(wid, \"_NET_ACTIVE_WINDOW\", [1, ts, 0, 0, 0])\n            elif state == \"close\":\n                if wnck_w is not None:\n                    wnck_w.close(ts)\n                elif self.x11 and self.dpy:\n                    self._send_net_wm_client_msg(wid, \"_NET_CLOSE_WINDOW\", [ts, 1, 0, 0, 0])\n                pump_events()\n                return {\"ok\": True}\n            pump_events()\n            updated = [w for w in self.list_windows() if self._parse_xid(w[\"id\"]) == wid]\n            return updated[0] if updated else target\n\n        return {\"ok\": False}\n\n    # -----------------------------------------------------------------------------------------------------------------\n    # Accessibility (AT-SPI 2.0 static calls + password subtree guard)\n    # -----------------------------------------------------------------------------------------------------------------\n\n    def _cache_ax_nodes(self, table_id: str, node_map: dict[str, object]) -> None:\n        self.ax_node_cache[table_id] = node_map\n        if table_id in self.ax_table_order:\n            self.ax_table_order.remove(table_id)\n        self.ax_table_order.append(table_id)\n        while len(self.ax_table_order) > 16:\n            old = self.ax_table_order.pop(0)\n            self.ax_node_cache.pop(old, None)\n\n    def _is_secure_atspi_node(self, node, role_code: int, role_name: str, states: list[str]) -> bool:\n        if role_code == 40:\n            return True\n        low_role = role_name.lower()\n        if \"password\" in low_role:\n            return True\n        for st in states:\n            low_st = st.lower()\n            if low_st == \"password\":\n                return True\n            if low_st == \"protected\" and any(k in low_role for k in (\"text\", \"field\", \"edit\", \"entry\", \"input\")):\n                return True\n        return False\n\n    def _map_atspi_role(self, role_code: int, role_name: str) -> str:\n        low = role_name.lower().replace(\" \", \"_\")\n        if role_code == 40 or \"password\" in low:\n            return \"password\"\n        if low == \"push_button\":\n            return \"button\"\n        if low == \"text\":\n            return \"textfield\"\n        return low or \"unknown\"\n\n    def query_ax(self, params: dict) -> dict:\n        pump_events()\n        if not self.atspi_ok:\n            self._ensure_atspi()\n        if not self.atspi_ok or Atspi is None:\n            return {\n                \"unavailable\": True,\n                \"reason\": self.atspi_reason or \"atspi_unavailable\",\n                \"app\": params.get(\"appName\") or \"Desktop\",\n                \"pid\": int(params.get(\"pid\") or 0),\n                \"elements\": [],\n            }\n\n        target_pid = params.get(\"pid\")\n        target_title = str(params.get(\"windowTitle\") or \"\").strip()\n        table_id = str(params.get(\"tableId\") or f\"ax-linux-{int(time.time() * 1000)}\")\n\n        desktop = Atspi.get_desktop(0)\n        try:\n            n_apps = desktop.get_child_count() if desktop is not None else 0\n        except Exception:\n            n_apps = 0\n        if desktop is None or n_apps <= 0:\n            pump_events()\n            time.sleep(0.15)\n            desktop = Atspi.get_desktop(0)\n            try:\n                n_apps = desktop.get_child_count() if desktop is not None else 0\n            except Exception:\n                n_apps = 0\n        if desktop is None:\n            return {\n                \"unavailable\": True,\n                \"reason\": \"atspi_desktop_null\",\n                \"app\": params.get(\"appName\") or \"Desktop\",\n                \"pid\": int(target_pid or 0),\n                \"elements\": [],\n            }\n        chosen_root = None\n        chosen_app_name = str(params.get(\"appName\") or \"\")\n        chosen_pid = int(target_pid or 0)\n        chosen_title = target_title\n\n        # Pass 1: match explicit target_pid / target_title, or active/focused window across apps\n        fallback_root = None\n        fallback_app = \"\"\n        fallback_pid = 0\n        fallback_title = \"\"\n\n        for i in range(n_apps):\n            app = desktop.get_child_at_index(i)\n            if app is None:\n                continue\n            try:\n                apid = int(app.get_process_id())\n            except Exception:\n                apid = 0\n            if target_pid is not None and apid != int(target_pid):\n                continue\n            aname = str(app.get_name() or \"\")\n            n_wins = app.get_child_count()\n            matched_win = None\n            active_win = None\n            for wi in range(n_wins):\n                wn = app.get_child_at_index(wi)\n                if wn is None:\n                    continue\n                wname = str(wn.get_name() or \"\")\n                try:\n                    st_list = [s.value_nick for s in wn.get_state_set().get_states()]\n                except Exception:\n                    st_list = []\n                if target_title and (target_title == wname or target_title.lower() in wname.lower()):\n                    matched_win = wn\n                    break\n                if \"active\" in st_list or \"focused\" in st_list:\n                    active_win = wn\n            if matched_win is not None:\n                chosen_root = matched_win\n                chosen_app_name = chosen_app_name or aname\n                chosen_pid = chosen_pid if chosen_pid > 0 else apid\n                chosen_title = str(matched_win.get_name() or \"\")\n                break\n            if active_win is not None:\n                chosen_root = active_win\n                chosen_app_name = chosen_app_name or aname\n                chosen_pid = chosen_pid if chosen_pid > 0 else apid\n                chosen_title = str(active_win.get_name() or \"\")\n                break\n            if fallback_root is None and (target_pid is not None or n_wins > 0):\n                first_w = app.get_child_at_index(0) if n_wins > 0 else None\n                fallback_root = first_w or app\n                fallback_app = aname\n                fallback_pid = apid\n                fallback_title = str(first_w.get_name() or \"\") if first_w is not None else \"\"\n\n        if chosen_root is None and fallback_root is not None:\n            chosen_root = fallback_root\n            chosen_app_name = chosen_app_name or fallback_app\n            chosen_pid = chosen_pid if chosen_pid > 0 else fallback_pid\n            chosen_title = chosen_title or fallback_title\n\n        if chosen_root is None:\n            return {\n                \"unavailable\": False,\n                \"app\": chosen_app_name or \"Desktop\",\n                \"pid\": chosen_pid,\n                \"windowTitle\": chosen_title,\n                \"elements\": [],\n            }\n\n        elements: list[dict] = []\n        node_map: dict[str, object] = {}\n        visited: set[int] = set()\n        max_nodes = 450\n        max_depth = 25\n\n        def walk(node, parent_id: str | None, depth: int, path_id: str) -> None:\n            if node is None or len(elements) >= max_nodes or depth > max_depth:\n                return\n            key = id(node)\n            if key in visited:\n                return\n            visited.add(key)\n\n            try:\n                ifaces = set(node.get_interfaces() or [])\n            except Exception:\n                ifaces = set()\n\n            try:\n                role = node.get_role()\n                role_code = int(role)\n                role_name = str(node.get_role_name() or \"\")\n            except Exception:\n                role_code = 0\n                role_name = \"unknown\"\n\n            try:\n                states = [str(s.value_nick) for s in node.get_state_set().get_states()]\n            except Exception:\n                states = []\n\n            is_pw = self._is_secure_atspi_node(node, role_code, role_name, states)\n            name = str(node.get_name() or \"\")\n            desc = \"\"\n            try:\n                desc = str(node.get_description() or \"\")\n            except Exception:\n                desc = \"\"\n\n            bounds = {\"x\": 0, \"y\": 0, \"width\": 0, \"height\": 0}\n            if \"Component\" in ifaces:\n                try:\n                    ext = Atspi.Component.get_extents(node, Atspi.CoordType.SCREEN)\n                    bounds = {\n                        \"x\": int(ext.x),\n                        \"y\": int(ext.y),\n                        \"width\": int(ext.width),\n                        \"height\": int(ext.height),\n                    }\n                except Exception:\n                    pass\n\n            actions: list[str] = []\n            if not is_pw and \"Action\" in ifaces:\n                try:\n                    na = int(Atspi.Action.get_n_actions(node))\n                    for ai in range(na):\n                        an = str(Atspi.Action.get_action_name(node, ai) or \"\").lower()\n                        if an in (\"click\", \"press\", \"activate\"):\n                            if \"press\" not in actions:\n                                actions.append(\"press\")\n                        elif an == \"toggle\":\n                            if \"toggle\" not in actions:\n                                actions.append(\"toggle\")\n                        elif an == \"expand or contract\":\n                            if \"expand\" not in actions:\n                                actions.append(\"expand\")\n                except Exception:\n                    pass\n\n            value: str | None = None\n            if not is_pw:\n                if \"Text\" in ifaces or \"EditableText\" in ifaces:\n                    try:\n                        cnt = int(Atspi.Text.get_character_count(node))\n                        if cnt > 0:\n                            value = str(Atspi.Text.get_text(node, 0, min(cnt, 500)))\n                    except Exception:\n                        value = None\n                if value is None and \"Value\" in ifaces:\n                    try:\n                        value = str(Atspi.Value.get_current_value(node))\n                    except Exception:\n                        value = None\n\n            if \"EditableText\" in ifaces and not is_pw and \"type\" not in actions:\n                actions.append(\"type\")\n\n            mapped_role = self._map_atspi_role(role_code, role_name)\n            enabled = (\"enabled\" in states) and (\"sensitive\" in states if \"sensitive\" in states else True)\n            if not states:\n                enabled = True\n            focused = \"focused\" in states\n            visible = (\"visible\" in states) or (\"showing\" in states) or (bounds[\"width\"] > 0 and bounds[\"height\"] > 0)\n            actionable = len(actions) > 0 or mapped_role in (\n                \"button\", \"toggle_button\", \"check_box\", \"radio_button\",\n                \"textfield\", \"entry\", \"combo_box\", \"menu_item\", \"link\", \"tab\", \"slider\",\n            )\n\n            try:\n                child_count = int(node.get_child_count())\n            except Exception:\n                child_count = 0\n\n            node_id = path_id\n            node_map[node_id] = node\n\n            el = {\n                \"ref\": len(elements) + 1,\n                \"nodeId\": node_id,\n                **({\"parentId\": parent_id} if parent_id is not None else {}),\n                \"role\": mapped_role,\n                \"roleCode\": role_code,\n                \"name\": name,\n                **({\"value\": value} if value is not None else {}),\n                **({\"description\": desc} if desc else {}),\n                \"bounds\": bounds,\n                \"enabled\": bool(enabled),\n                \"focused\": bool(focused),\n                \"visible\": bool(visible),\n                \"actionable\": bool(actionable),\n                **({\"isPassword\": True} if is_pw else {}),\n                **({\"actions\": actions} if actions else {}),\n                \"childrenCount\": child_count,\n                \"states\": states,\n            }\n            elements.append(el)\n\n            # Never traverse children of password/secure widgets\n            if is_pw:\n                return\n\n            for ci in range(child_count):\n                if len(elements) >= max_nodes:\n                    break\n                try:\n                    ch = node.get_child_at_index(ci)\n                except Exception:\n                    ch = None\n                if ch is not None:\n                    walk(ch, node_id, depth + 1, f\"{path_id}.{ci}\")\n\n        walk(chosen_root, None, 0, \"0\")\n        self._cache_ax_nodes(table_id, node_map)\n\n        return {\n            \"unavailable\": False,\n            \"app\": chosen_app_name or \"Desktop\",\n            \"pid\": chosen_pid,\n            \"windowTitle\": chosen_title,\n            \"elements\": elements,\n        }\n\n    def ax_action(self, params: dict) -> dict:\n        pump_events()\n        kind = params.get(\"kind\")\n        table_id = str(params.get(\"tableId\") or \"\")\n        node_id = str(params.get(\"nodeId\") or \"\")\n        ax_only = bool(params.get(\"axOnly\"))\n\n        node = self.ax_node_cache.get(table_id, {}).get(node_id)\n        if node is None:\n            return {\"ok\": False, \"errorCode\": \"stale_target\", \"error\": \"AX node is no longer cached\"}\n\n        try:\n            role = node.get_role()\n            role_code = int(role)\n            role_name = str(node.get_role_name() or \"\")\n            states = [str(s.value_nick) for s in node.get_state_set().get_states()]\n        except Exception:\n            return {\"ok\": False, \"errorCode\": \"stale_target\", \"error\": \"AX node became invalid\"}\n\n        if self._is_secure_atspi_node(node, role_code, role_name, states):\n            return {\"ok\": False, \"errorCode\": \"secure_element_blocked\", \"error\": \"Secure element interaction blocked\"}\n\n        if states and (\"enabled\" not in states):\n            return {\"ok\": False, \"errorCode\": \"element_disabled\", \"error\": \"Target AX element is disabled\"}\n\n        try:\n            ifaces = set(node.get_interfaces() or [])\n        except Exception:\n            ifaces = set()\n\n        if kind == \"ax_focus\":\n            if \"Component\" in ifaces:\n                ok = bool(Atspi.Component.grab_focus(node))\n                if ok:\n                    pump_events()\n                    return {\"ok\": True}\n            if ax_only:\n                return {\"ok\": False, \"errorCode\": \"ax_focus_failed\", \"error\": \"AT-SPI grab_focus failed\"}\n            return {\"ok\": False, \"errorCode\": \"ax_focus_failed\", \"error\": \"Target lacks Component focus support\"}\n\n        if kind == \"ax_press\":\n            if \"Action\" in ifaces:\n                na = int(Atspi.Action.get_n_actions(node))\n                best_idx = 0 if na > 0 else -1\n                for ai in range(na):\n                    an = str(Atspi.Action.get_action_name(node, ai) or \"\").lower()\n                    if an in (\"click\", \"press\", \"activate\", \"toggle\"):\n                        best_idx = ai\n                        break\n                if best_idx >= 0 and bool(Atspi.Action.do_action(node, best_idx)):\n                    pump_events()\n                    return {\"ok\": True}\n            if ax_only:\n                return {\"ok\": False, \"errorCode\": \"ax_focus_failed\", \"error\": \"AT-SPI Action.do_action failed\"}\n            return {\"ok\": False, \"errorCode\": \"ax_focus_failed\", \"error\": \"Target has no invokable AT-SPI action\"}\n\n        if kind == \"ax_type\":\n            text = str(params.get(\"text\") or \"\")\n            clear_first = bool(params.get(\"clearFirst\"))\n            submit = bool(params.get(\"submit\"))\n            focused_ok = False\n            if \"Component\" in ifaces:\n                focused_ok = bool(Atspi.Component.grab_focus(node))\n            if \"EditableText\" in ifaces:\n                if clear_first:\n                    ok = bool(Atspi.EditableText.set_text_contents(node, text))\n                else:\n                    existing = \"\"\n                    if \"Text\" in ifaces:\n                        cnt = int(Atspi.Text.get_character_count(node))\n                        if cnt > 0:\n                            existing = str(Atspi.Text.get_text(node, 0, cnt))\n                    ok = bool(Atspi.EditableText.set_text_contents(node, existing + text))\n                if ok:\n                    pump_events()\n                    if submit:\n                        self.hid_press_key({\"key\": \"Return\", \"modifiers\": [], \"repeat\": 1})\n                    return {\"ok\": True}\n            if ax_only:\n                return {\"ok\": False, \"errorCode\": \"ax_focus_failed\", \"error\": \"AT-SPI EditableText failed\"}\n            if not focused_ok:\n                return {\"ok\": False, \"errorCode\": \"ax_focus_failed\", \"error\": \"Could not focus element for typing\"}\n            self.hid_type_text({\"text\": text, \"clearFirst\": clear_first, \"submit\": submit})\n            return {\"ok\": True}\n\n        return {\"ok\": False, \"errorCode\": \"unsupported_action\", \"error\": f\"Unknown AX action {kind}\"}\n\n    # -----------------------------------------------------------------------------------------------------------------\n    # HID Input (XTEST + XGetKeyboardMapping + spare keycode Unicode + CLI fallback)\n    # -----------------------------------------------------------------------------------------------------------------\n\n    def _x11_lookup_keysym(self, keysym: int) -> tuple[int, int]:\n        \"\"\"Return (keycode, modifiers_col) where col bit 0=Shift, bit 1=ISO_Level3_Shift.\"\"\"\n        if not self.x11 or not self.dpy or keysym == 0:\n            return 0, 0\n        min_kc = ctypes.c_int(0)\n        max_kc = ctypes.c_int(0)\n        self.x11.XDisplayKeycodes(self.dpy, ctypes.byref(min_kc), ctypes.byref(max_kc))\n        kpk = ctypes.c_int(0)\n        count = max_kc.value - min_kc.value + 1\n        mapping = self.x11.XGetKeyboardMapping(self.dpy, min_kc.value, count, ctypes.byref(kpk))\n        if not mapping:\n            return 0, 0\n        try:\n            cols = int(kpk.value)\n            for col in range(min(4, cols)):\n                for i in range(count):\n                    sym = int(mapping[i * cols + col])\n                    if sym == keysym:\n                        return min_kc.value + i, col\n            return 0, 0\n        finally:\n            self.x11.XFree(mapping)\n\n    def _x11_find_spare_keycode(self) -> int:\n        if not self.x11 or not self.dpy:\n            return 0\n        min_kc = ctypes.c_int(0)\n        max_kc = ctypes.c_int(0)\n        self.x11.XDisplayKeycodes(self.dpy, ctypes.byref(min_kc), ctypes.byref(max_kc))\n        kpk = ctypes.c_int(0)\n        count = max_kc.value - min_kc.value + 1\n        mapping = self.x11.XGetKeyboardMapping(self.dpy, min_kc.value, count, ctypes.byref(kpk))\n        if not mapping:\n            return 0\n        try:\n            cols = int(kpk.value)\n            for i in range(count - 1, -1, -1):\n                if all(int(mapping[i * cols + c]) == 0 for c in range(cols)):\n                    return min_kc.value + i\n            return 0\n        finally:\n            self.x11.XFree(mapping)\n\n    def _x11_resolve_keysym(self, key_name: str) -> int:\n        if not self.x11:\n            return 0\n        if key_name in _KEY_NAME_ALIASES:\n            canonical = _KEY_NAME_ALIASES[key_name]\n        else:\n            trimmed = key_name.strip()\n            canonical = _KEY_NAME_ALIASES.get(trimmed.lower(), trimmed)\n        if len(canonical) == 1:\n            cp = ord(canonical)\n            if 0x20 <= cp <= 0x7E:\n                return cp\n            sym = self.x11.XStringToKeysym(f\"U{cp:04X}\".encode(\"ascii\"))\n            if sym:\n                return int(sym)\n            return 0x01000000 | cp\n        sym = self.x11.XStringToKeysym(canonical.encode(\"utf-8\"))\n        if sym:\n            return int(sym)\n        if len(key_name) == 1:\n            cp = ord(key_name)\n            return 0x01000000 | cp\n        return 0\n\n    def _x11_send_keycode(self, kc: int, down: bool) -> None:\n        if self.xtst and self.dpy and kc > 0:\n            self.xtst.XTestFakeKeyEvent(self.dpy, kc, 1 if down else 0, 0)\n\n    def _x11_press_keysym(self, keysym: int) -> bool:\n        if not self.x11 or not self.xtst or not self.dpy or keysym == 0:\n            return False\n        kc, col = self._x11_lookup_keysym(keysym)\n        shift_kc = int(self.x11.XKeysymToKeycode(self.dpy, self.x11.XStringToKeysym(b\"Shift_L\")))\n        altgr_kc = int(self.x11.XKeysymToKeycode(self.dpy, self.x11.XStringToKeysym(b\"ISO_Level3_Shift\")))\n        if kc > 0:\n            need_shift = (col & 1) != 0 and shift_kc > 0\n            need_altgr = (col & 2) != 0 and altgr_kc > 0\n            if need_shift:\n                self._x11_send_keycode(shift_kc, True)\n            if need_altgr:\n                self._x11_send_keycode(altgr_kc, True)\n            self._x11_send_keycode(kc, True)\n            self._x11_send_keycode(kc, False)\n            if need_altgr:\n                self._x11_send_keycode(altgr_kc, False)\n            if need_shift:\n                self._x11_send_keycode(shift_kc, False)\n            self.x11.XSync(self.dpy, False)\n            return True\n\n        spare = self._x11_find_spare_keycode()\n        if spare <= 0:\n            return False\n        syms = (ctypes.c_ulong * 2)(keysym, keysym)\n        self.x11.XChangeKeyboardMapping(self.dpy, spare, 2, syms, 1)\n        self.x11.XSync(self.dpy, False)\n        time.sleep(0.02)\n        self._x11_send_keycode(spare, True)\n        self._x11_send_keycode(spare, False)\n        self.x11.XSync(self.dpy, False)\n        time.sleep(0.008)\n        empty = (ctypes.c_ulong * 2)(0, 0)\n        self.x11.XChangeKeyboardMapping(self.dpy, spare, 2, empty, 1)\n        self.x11.XSync(self.dpy, False)\n        return True\n\n    def _btn_num(self, name: str) -> int:\n        if name == \"right\":\n            return 3\n        if name == \"middle\":\n            return 2\n        return 1\n\n    def hid_move(self, params: dict) -> dict:\n        x = int(round(params[\"x\"]))\n        y = int(round(params[\"y\"]))\n        if self.xtst and self.dpy:\n            self.xtst.XTestFakeMotionEvent(self.dpy, -1, x, y, 0)\n            self.x11.XSync(self.dpy, False)\n            return {\"ok\": True}\n        if shutil.which(\"xdotool\"):\n            subprocess.check_call([\"xdotool\", \"mousemove\", str(x), str(y)], stderr=subprocess.DEVNULL, timeout=2.0)\n            return {\"ok\": True}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No pointer driver available\"}\n\n    def hid_click(self, params: dict) -> dict:\n        x = params.get(\"x\")\n        y = params.get(\"y\")\n        btn = self._btn_num(str(params.get(\"button\") or \"left\"))\n        count = max(1, min(3, int(params.get(\"count\") or 1)))\n        mods = [str(m) for m in (params.get(\"modifiers\") or [])]\n\n        if self.xtst and self.dpy:\n            mod_kcs: list[int] = []\n            for m in mods:\n                msym = self._x11_resolve_keysym(_MODIFIER_KEYSYMS.get(m.lower(), m))\n                mkc = int(self.x11.XKeysymToKeycode(self.dpy, msym)) if msym else 0\n                if mkc > 0:\n                    mod_kcs.append(mkc)\n                    self._x11_send_keycode(mkc, True)\n            if x is not None and y is not None:\n                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)\n            for i in range(count):\n                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)\n                self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)\n                if i + 1 < count:\n                    time.sleep(0.03)\n            for mkc in reversed(mod_kcs):\n                self._x11_send_keycode(mkc, False)\n            self.x11.XSync(self.dpy, False)\n            return {\"ok\": True}\n\n        if shutil.which(\"xdotool\"):\n            if x is not None and y is not None:\n                subprocess.check_call([\"xdotool\", \"mousemove\", str(int(round(x))), str(int(round(y)))], stderr=subprocess.DEVNULL, timeout=2.0)\n            subprocess.check_call([\"xdotool\", \"click\", \"--repeat\", str(count), str(btn)], stderr=subprocess.DEVNULL, timeout=2.0)\n            return {\"ok\": True}\n\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No pointer driver available\"}\n\n    def hid_hold_mouse(self, params: dict) -> dict:\n        x = params.get(\"x\")\n        y = params.get(\"y\")\n        btn = self._btn_num(str(params.get(\"button\") or \"left\"))\n        if self.xtst and self.dpy:\n            if x is not None and y is not None:\n                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)\n            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)\n            self.x11.XSync(self.dpy, False)\n            self.held_buttons.add(btn)\n            return {\"ok\": True}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No pointer driver available\"}\n\n    def hid_release_mouse(self, params: dict) -> dict:\n        x = params.get(\"x\")\n        y = params.get(\"y\")\n        btn = self._btn_num(str(params.get(\"button\") or \"left\"))\n        if self.xtst and self.dpy:\n            if x is not None and y is not None:\n                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)\n            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)\n            self.x11.XSync(self.dpy, False)\n            self.held_buttons.discard(btn)\n            return {\"ok\": True}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No pointer driver available\"}\n\n    def hid_drag(self, params: dict) -> dict:\n        fx = float(params[\"fromX\"])\n        fy = float(params[\"fromY\"])\n        tx = float(params[\"toX\"])\n        ty = float(params[\"toY\"])\n        btn = self._btn_num(str(params.get(\"button\") or \"left\"))\n        steps = max(2, min(60, int(params.get(\"steps\") or 10)))\n        dur_ms = max(0, int(params.get(\"durationMs\") or 120))\n        step_sleep = (dur_ms / 1000.0) / steps if dur_ms > 0 else 0.0\n\n        if self.xtst and self.dpy:\n            self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(fx)), int(round(fy)), 0)\n            self.x11.XSync(self.dpy, False)\n            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)\n            self.held_buttons.add(btn)\n            self.x11.XSync(self.dpy, False)\n            for i in range(1, steps + 1):\n                t = i / float(steps)\n                cx = int(round(fx + (tx - fx) * t))\n                cy = int(round(fy + (ty - fy) * t))\n                self.xtst.XTestFakeMotionEvent(self.dpy, -1, cx, cy, 0)\n                self.x11.XSync(self.dpy, False)\n                if step_sleep > 0:\n                    time.sleep(step_sleep)\n            self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)\n            self.held_buttons.discard(btn)\n            self.x11.XSync(self.dpy, False)\n            return {\"ok\": True}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No pointer driver available\"}\n\n    def hid_scroll(self, params: dict) -> dict:\n        x = params.get(\"x\")\n        y = params.get(\"y\")\n        dx = int(round(params.get(\"dx\") or 0))\n        dy = int(round(params.get(\"dy\") or 0))\n        clicks = max(1, int(params.get(\"clicks\") or 1))\n        if self.xtst and self.dpy:\n            if x is not None and y is not None:\n                self.xtst.XTestFakeMotionEvent(self.dpy, -1, int(round(x)), int(round(y)), 0)\n            if dy != 0:\n                btn = 5 if dy > 0 else 4\n                cnt = abs(dy) * clicks\n                for _ in range(min(cnt, 50)):\n                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)\n                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)\n            if dx != 0:\n                btn = 7 if dx > 0 else 6\n                cnt = abs(dx) * clicks\n                for _ in range(min(cnt, 50)):\n                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 1, 0)\n                    self.xtst.XTestFakeButtonEvent(self.dpy, btn, 0, 0)\n            self.x11.XSync(self.dpy, False)\n            return {\"ok\": True}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No pointer driver available\"}\n\n    def hid_press_key(self, params: dict) -> dict:\n        key = str(params.get(\"key\") or \"\")\n        mods = [str(m) for m in (params.get(\"modifiers\") or [])]\n        repeat = max(1, min(100, int(params.get(\"repeat\") or 1)))\n        if self.x11 and self.xtst and self.dpy:\n            ksym = self._x11_resolve_keysym(key)\n            if not ksym:\n                return {\"ok\": False, \"errorCode\": \"invalid_key\", \"error\": f\"Unknown or unsupported key: {key}\"}\n            mod_kcs: list[int] = []\n            for m in mods:\n                msym = self._x11_resolve_keysym(_MODIFIER_KEYSYMS.get(m.lower(), m))\n                mkc = int(self.x11.XKeysymToKeycode(self.dpy, msym)) if msym else 0\n                if not msym or mkc <= 0:\n                    for prev_mkc in reversed(mod_kcs):\n                        self._x11_send_keycode(prev_mkc, False)\n                    if mod_kcs:\n                        self.x11.XSync(self.dpy, False)\n                    return {\"ok\": False, \"errorCode\": \"invalid_key\", \"error\": f\"Unknown or unsupported modifier: {m}\"}\n                mod_kcs.append(mkc)\n                self._x11_send_keycode(mkc, True)\n            pressed_ok = True\n            for _ in range(repeat):\n                if not self._x11_press_keysym(ksym):\n                    pressed_ok = False\n                    break\n            for mkc in reversed(mod_kcs):\n                self._x11_send_keycode(mkc, False)\n            self.x11.XSync(self.dpy, False)\n            if not pressed_ok:\n                return {\"ok\": False, \"errorCode\": \"invalid_key\", \"error\": f\"Unknown or unsupported key: {key}\"}\n            return {\"ok\": True}\n        if shutil.which(\"wtype\"):\n            subprocess.check_call([\"wtype\", \"-k\", key], stderr=subprocess.DEVNULL, timeout=2.0)\n            return {\"ok\": True}\n        if shutil.which(\"xdotool\"):\n            subprocess.check_call([\"xdotool\", \"key\", key], stderr=subprocess.DEVNULL, timeout=2.0)\n            return {\"ok\": True}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No keyboard driver available\"}\n\n    def hid_hold_key(self, params: dict) -> dict:\n        key = str(params.get(\"key\") or \"\")\n        if self.x11 and self.xtst and self.dpy:\n            ksym = self._x11_resolve_keysym(key)\n            if not ksym:\n                return {\"ok\": False, \"errorCode\": \"invalid_key\", \"error\": f\"Unknown or unsupported key: {key}\"}\n            kc, _ = self._x11_lookup_keysym(ksym)\n            if kc <= 0:\n                kc = int(self.x11.XKeysymToKeycode(self.dpy, ksym))\n            if kc > 0:\n                self._x11_send_keycode(kc, True)\n                self.x11.XSync(self.dpy, False)\n                if key not in self.held_keys:\n                    self.held_keys.append(key)\n                return {\"ok\": True}\n            return {\"ok\": False, \"errorCode\": \"invalid_key\", \"error\": f\"Unknown or unsupported key: {key}\"}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"Unable to hold key\"}\n\n    def hid_release_key(self, params: dict) -> dict:\n        key = str(params.get(\"key\") or \"\")\n        if self.x11 and self.xtst and self.dpy:\n            ksym = self._x11_resolve_keysym(key)\n            if not ksym:\n                return {\"ok\": False, \"errorCode\": \"invalid_key\", \"error\": f\"Unknown or unsupported key: {key}\"}\n            kc, _ = self._x11_lookup_keysym(ksym)\n            if kc <= 0:\n                kc = int(self.x11.XKeysymToKeycode(self.dpy, ksym))\n            if kc > 0:\n                self._x11_send_keycode(kc, False)\n                self.x11.XSync(self.dpy, False)\n                if key in self.held_keys:\n                    self.held_keys.remove(key)\n                return {\"ok\": True}\n            return {\"ok\": False, \"errorCode\": \"invalid_key\", \"error\": f\"Unknown or unsupported key: {key}\"}\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"Unable to release key\"}\n\n    def hid_type_text(self, params: dict) -> dict:\n        text = str(params.get(\"text\") or \"\")\n        clear_first = bool(params.get(\"clearFirst\"))\n        paste_fast = bool(params.get(\"pasteFastPath\"))\n        submit = bool(params.get(\"submit\"))\n\n        if clear_first:\n            self.hid_press_key({\"key\": \"a\", \"modifiers\": [\"ctrl\"], \"repeat\": 1})\n            self.hid_press_key({\"key\": \"BackSpace\", \"modifiers\": [], \"repeat\": 1})\n\n        if paste_fast and len(text) > 64:\n            prev_clip = None\n            try:\n                prev = self.clipboard_read({\"kind\": \"text\"})\n                if prev.get(\"kind\") == \"text\":\n                    prev_clip = prev.get(\"text\")\n            except Exception:\n                prev_clip = None\n            try:\n                self.clipboard_write({\"kind\": \"text\", \"text\": text})\n                time.sleep(0.02)\n                self.hid_press_key({\"key\": \"v\", \"modifiers\": [\"ctrl\"], \"repeat\": 1})\n                time.sleep(0.03)\n                if submit:\n                    self.hid_press_key({\"key\": \"Return\", \"modifiers\": [], \"repeat\": 1})\n                return {\"ok\": True}\n            finally:\n                if prev_clip is not None:\n                    try:\n                        self.clipboard_write({\"kind\": \"text\", \"text\": prev_clip})\n                    except Exception:\n                        pass\n\n        if self.x11 and self.xtst and self.dpy:\n            for ch in text:\n                if ch == \"\\n\":\n                    self._x11_press_keysym(self._x11_resolve_keysym(\"Return\"))\n                elif ch == \"\\t\":\n                    self._x11_press_keysym(self._x11_resolve_keysym(\"Tab\"))\n                else:\n                    self._x11_press_keysym(self._x11_resolve_keysym(ch))\n            if submit:\n                self._x11_press_keysym(self._x11_resolve_keysym(\"Return\"))\n            if text or submit:\n                time.sleep(min(0.08, 0.025 + 0.002 * len(text)))\n            return {\"ok\": True}\n\n        if shutil.which(\"wtype\"):\n            subprocess.check_call([\"wtype\", text], stderr=subprocess.DEVNULL, timeout=5.0)\n            if submit:\n                subprocess.check_call([\"wtype\", \"-k\", \"Return\"], stderr=subprocess.DEVNULL, timeout=2.0)\n            return {\"ok\": True}\n\n        return {\"ok\": False, \"errorCode\": \"hid_unavailable\", \"error\": \"No keyboard driver available\"}\n\n    def hid_release_all(self, params: dict) -> dict:\n        drag_origin = params.get(\"dragOrigin\")\n        extra_buttons = params.get(\"buttons\") or []\n        extra_keys = [str(k) for k in (params.get(\"keys\") or [])]\n        if self.x11 and self.xtst and self.dpy:\n            # Query active pointer button mask via XQueryPointer\n            root = self.x11.XDefaultRootWindow(self.dpy)\n            rr = ctypes.c_ulong(0)\n            cr = ctypes.c_ulong(0)\n            rx = ctypes.c_int(0)\n            ry = ctypes.c_int(0)\n            wx = ctypes.c_int(0)\n            wy = ctypes.c_int(0)\n            mask = ctypes.c_uint(0)\n            self.x11.XQueryPointer(\n                self.dpy, root, ctypes.byref(rr), ctypes.byref(cr),\n                ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask),\n            )\n            btn_bits = {1: 1 << 8, 2: 1 << 9, 3: 1 << 10}\n            active_btns = set(self.held_buttons)\n            for b_name in extra_buttons:\n                active_btns.add(self._btn_num(str(b_name)))\n            for b, bit in btn_bits.items():\n                if mask.value & bit:\n                    active_btns.add(b)\n\n            if active_btns and isinstance(drag_origin, dict):\n                ox = int(round(float(drag_origin[\"x\"])))\n                oy = int(round(float(drag_origin[\"y\"])))\n                self.xtst.XTestFakeMotionEvent(self.dpy, -1, ox, oy, 0)\n                self.x11.XSync(self.dpy, False)\n\n            for b in sorted(active_btns):\n                self.xtst.XTestFakeButtonEvent(self.dpy, b, 0, 0)\n            self.held_buttons.clear()\n\n            # Release tracked keys in reverse order\n            all_keys = list(self.held_keys)\n            for k in extra_keys:\n                if k not in all_keys:\n                    all_keys.append(k)\n            for k in reversed(all_keys):\n                ksym = self._x11_resolve_keysym(k)\n                kc, _ = self._x11_lookup_keysym(ksym)\n                if kc <= 0:\n                    kc = int(self.x11.XKeysymToKeycode(self.dpy, ksym))\n                if kc > 0:\n                    self._x11_send_keycode(kc, False)\n            self.held_keys.clear()\n\n            # Release any currently held X11 keycodes from XQueryKeymap\n            keymap = (ctypes.c_char * 32)()\n            self.x11.XQueryKeymap(self.dpy, keymap)\n            for byte_idx in range(32):\n                bval = int.from_bytes(keymap[byte_idx], \"little\")\n                if bval == 0:\n                    continue\n                for bit in range(8):\n                    if bval & (1 << bit):\n                        kc = byte_idx * 8 + bit\n                        if kc >= 8:\n                            self._x11_send_keycode(kc, False)\n\n            # Explicitly ensure standard modifiers are released\n            for mod in (\"Shift_L\", \"Shift_R\", \"Control_L\", \"Control_R\", \"Alt_L\", \"Alt_R\", \"Super_L\", \"Super_R\"):\n                msym = self.x11.XStringToKeysym(mod.encode(\"ascii\"))\n                mkc = int(self.x11.XKeysymToKeycode(self.dpy, msym)) if msym else 0\n                if mkc > 0:\n                    self._x11_send_keycode(mkc, False)\n\n            self.x11.XSync(self.dpy, False)\n            return {\"ok\": True}\n\n        return {\"ok\": True}\n\n    # -----------------------------------------------------------------------------------------------------------------\n    # Clipboard\n    # -----------------------------------------------------------------------------------------------------------------\n\n    def clipboard_read(self, params: dict) -> dict:\n        kind = str(params.get(\"kind\") or \"auto\")\n        pump_events()\n        if self.gtk_ok and Gtk is not None and Gdk is not None:\n            cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)\n            if kind == \"image\" or kind == \"auto\":\n                try:\n                    pb = cb.wait_for_image()\n                    pump_events()\n                except Exception:\n                    pb = None\n                if pb is not None and (kind == \"image\" or not cb.wait_is_text_available()):\n                    ok, png_bytes = pb.save_to_bufferv(\"png\", [], [])\n                    if ok:\n                        return {\n                            \"kind\": \"image\",\n                            \"imageBase64\": base64.b64encode(bytes(png_bytes)).decode(\"ascii\"),\n                            \"mimeType\": \"image/png\",\n                            \"width\": int(pb.get_width()),\n                            \"height\": int(pb.get_height()),\n                        }\n            if kind == \"text\" or kind == \"auto\":\n                try:\n                    txt = cb.wait_for_text()\n                    pump_events()\n                except Exception:\n                    txt = None\n                if txt is not None:\n                    return {\"kind\": \"text\", \"text\": str(txt)}\n            if kind == \"auto\":\n                try:\n                    pb = cb.wait_for_image()\n                    pump_events()\n                except Exception:\n                    pb = None\n                if pb is not None:\n                    ok, png_bytes = pb.save_to_bufferv(\"png\", [], [])\n                    if ok:\n                        return {\n                            \"kind\": \"image\",\n                            \"imageBase64\": base64.b64encode(bytes(png_bytes)).decode(\"ascii\"),\n                            \"mimeType\": \"image/png\",\n                            \"width\": int(pb.get_width()),\n                            \"height\": int(pb.get_height()),\n                        }\n            return {\"kind\": \"empty\"}\n\n        if os.environ.get(\"WAYLAND_DISPLAY\") and shutil.which(\"wl-paste\"):\n            if kind == \"image\":\n                raw = subprocess.check_output([\"wl-paste\", \"-n\", \"-t\", \"image/png\"], stderr=subprocess.DEVNULL, timeout=2.0)\n                return {\"kind\": \"image\", \"imageBase64\": base64.b64encode(raw).decode(\"ascii\"), \"mimeType\": \"image/png\"}\n            txt = subprocess.check_output([\"wl-paste\", \"-n\"], stderr=subprocess.DEVNULL, text=True, timeout=2.0)\n            return {\"kind\": \"text\", \"text\": txt}\n\n        if shutil.which(\"xclip\"):\n            if kind == \"image\":\n                raw = subprocess.check_output([\"xclip\", \"-o\", \"-selection\", \"clipboard\", \"-t\", \"image/png\"], stderr=subprocess.DEVNULL, timeout=2.0)\n                return {\"kind\": \"image\", \"imageBase64\": base64.b64encode(raw).decode(\"ascii\"), \"mimeType\": \"image/png\"}\n            txt = subprocess.check_output([\"xclip\", \"-o\", \"-selection\", \"clipboard\"], stderr=subprocess.DEVNULL, text=True, timeout=2.0)\n            return {\"kind\": \"text\", \"text\": txt}\n\n        return {\"kind\": \"empty\"}\n\n    def clipboard_write(self, params: dict) -> dict:\n        kind = str(params.get(\"kind\") or \"\")\n        pump_events()\n        if self.gtk_ok and Gtk is not None and Gdk is not None:\n            cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)\n            if kind == \"text\":\n                text = str(params.get(\"text\") or \"\")\n                cb.set_text(text, -1)\n                cb.store()\n                pump_events()\n                return {\"ok\": True}\n            if kind == \"image\" and GdkPixbuf is not None:\n                raw = base64.b64decode(str(params.get(\"imageBase64\") or \"\"))\n                loader = GdkPixbuf.PixbufLoader.new_with_type(\"png\")\n                loader.write(raw)\n                loader.close()\n                pb = loader.get_pixbuf()\n                if pb is None:\n                    return {\"ok\": False}\n                cb.set_image(pb)\n                cb.store()\n                pump_events()\n                return {\"ok\": True}\n            return {\"ok\": False}\n\n        if os.environ.get(\"WAYLAND_DISPLAY\") and shutil.which(\"wl-copy\"):\n            if kind == \"text\":\n                subprocess.run([\"wl-copy\"], input=str(params.get(\"text\") or \"\"), text=True, check=True, timeout=2.0)\n                return {\"ok\": True}\n            if kind == \"image\":\n                raw = base64.b64decode(str(params.get(\"imageBase64\") or \"\"))\n                subprocess.run([\"wl-copy\", \"-t\", \"image/png\"], input=raw, check=True, timeout=2.0)\n                return {\"ok\": True}\n\n        if shutil.which(\"xclip\"):\n            if kind == \"text\":\n                subprocess.run([\"xclip\", \"-i\", \"-selection\", \"clipboard\"], input=str(params.get(\"text\") or \"\"), text=True, check=True, timeout=2.0)\n                return {\"ok\": True}\n            if kind == \"image\":\n                raw = base64.b64decode(str(params.get(\"imageBase64\") or \"\"))\n                subprocess.run([\"xclip\", \"-i\", \"-selection\", \"clipboard\", \"-t\", \"image/png\"], input=raw, check=True, timeout=2.0)\n                return {\"ok\": True}\n\n        return {\"ok\": False}\n\n    # -----------------------------------------------------------------------------------------------------------------\n    # Request Dispatch\n    # -----------------------------------------------------------------------------------------------------------------\n\n    def handle_request(self, req: dict) -> dict:\n        op = req.get(\"op\")\n        params = req.get(\"params\") or {}\n        if op == \"capabilities\":\n            return self.capabilities()\n        if op == \"list_displays\":\n            return {\"displays\": self.list_displays()}\n        if op == \"observe_screen\":\n            return self.observe_screen(params)\n        if op == \"list_windows\":\n            return {\"windows\": self.list_windows()}\n        if op == \"manage_window\":\n            return self.manage_window(params)\n        if op == \"query_ax\":\n            return self.query_ax(params)\n        if op == \"ax_action\":\n            return self.ax_action(params)\n        if op == \"hid_move\":\n            return self.hid_move(params)\n        if op == \"hid_click\":\n            return self.hid_click(params)\n        if op == \"hid_hold_mouse\":\n            return self.hid_hold_mouse(params)\n        if op == \"hid_release_mouse\":\n            return self.hid_release_mouse(params)\n        if op == \"hid_drag\":\n            return self.hid_drag(params)\n        if op == \"hid_scroll\":\n            return self.hid_scroll(params)\n        if op == \"hid_press_key\":\n            return self.hid_press_key(params)\n        if op == \"hid_hold_key\":\n            return self.hid_hold_key(params)\n        if op == \"hid_release_key\":\n            return self.hid_release_key(params)\n        if op == \"hid_type_text\":\n            return self.hid_type_text(params)\n        if op == \"hid_release_all\":\n            return self.hid_release_all(params)\n        if op == \"clipboard_read\":\n            return self.clipboard_read(params)\n        if op == \"clipboard_write\":\n            return self.clipboard_write(params)\n        if op == \"ping\":\n            return {\"pong\": True}\n        raise ValueError(f\"Unknown worker operation: {op}\")\n\n\ndef main() -> None:\n    worker = LinuxWorker()\n    write_ndjson({\"ready\": True, \"capabilities\": worker.capabilities(refresh_atspi=False)})\n\n    def process_line(raw_line: str) -> bool:\n        stripped = raw_line.strip()\n        if not stripped:\n            return True\n        req_id = None\n        try:\n            req = json.loads(stripped)\n            req_id = req.get(\"id\")\n            if req.get(\"op\") == \"shutdown\":\n                write_ndjson({\"id\": req_id, \"ok\": True, \"result\": {\"shutdown\": True}})\n                return False\n            res = worker.handle_request(req)\n            write_ndjson({\"id\": req_id, \"ok\": True, \"result\": res})\n        except Exception as exc:\n            write_ndjson({\n                \"id\": req_id,\n                \"ok\": False,\n                \"error\": {\n                    \"code\": \"worker_error\",\n                    \"message\": str(exc),\n                    \"detail\": traceback.format_exc(limit=4),\n                },\n            })\n        return True\n\n    if GLib is not None:\n        loop = GLib.MainLoop()\n        stdin_fd = sys.stdin.fileno()\n        buf = bytearray()\n\n        def on_stdin(_fd, condition) -> bool:\n            if condition & GLib.IO_IN:\n                try:\n                    chunk = os.read(stdin_fd, 65536)\n                except BlockingIOError:\n                    return True\n                except Exception:\n                    loop.quit()\n                    return False\n                if not chunk:\n                    loop.quit()\n                    return False\n                buf.extend(chunk)\n                while True:\n                    nl = buf.find(b\"\\n\")\n                    if nl < 0:\n                        break\n                    line_bytes = bytes(buf[:nl])\n                    del buf[:nl + 1]\n                    if not process_line(line_bytes.decode(\"utf-8\", \"replace\")):\n                        loop.quit()\n                        return False\n            if condition & (GLib.IO_HUP | GLib.IO_ERR):\n                loop.quit()\n                return False\n            return True\n\n        GLib.io_add_watch(stdin_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)\n        try:\n            loop.run()\n        finally:\n            worker.close()\n    else:\n        try:\n            for line in sys.stdin:\n                if not process_line(line):\n                    break\n        finally:\n            worker.close()\n\n\nif __name__ == \"__main__\":\n    main()\n";

const SENSITIVE_ENV_RE =
  /^ANCILLA_|_(?:API_KEY|API_TOKEN|SECRET|SECRET_ACCESS_KEY|SESSION_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|BOT_TOKEN|PERSONAL_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|AUTHKEY|SERVICE_ROLE_KEY)$|^(?:AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GH_TOKEN|GITHUB_TOKEN|COPILOT_GITHUB_TOKEN|HF_TOKEN|NPM_TOKEN|FIREBASE_TOKEN|VERCEL_TOKEN|SLACK_TOKEN|DISCORD_TOKEN|MUSE_TOKEN|CLOUDSDK_AUTH_ACCESS_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|DATABASE_URL|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD|TAILSCALE_AUTHKEY|TS_AUTHKEY)$/i;

function buildScrubbedEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v !== "string") continue;
      if (SENSITIVE_ENV_RE.test(k)) continue;
      clean[k] = v;
    }
  }
  return clean;
}

export interface ExecCommandResult {
  stdout: string | Buffer;
  stderr: string | Buffer;
  exitCode: number;
}

export type ExecCommandFn = (
  file: string,
  args: string[],
  opts?: {
    env?: NodeJS.ProcessEnv;
    input?: string;
    encoding?: BufferEncoding | "buffer";
    timeoutMs?: number;
    maxBuffer?: number;
    detached?: boolean;
  },
) => Promise<ExecCommandResult & { pid?: number }>;

export interface WorkerChildLike {
  pid?: number;
  stdin: { write(chunk: string): boolean; end(): void } | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  killed?: boolean;
  exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  removeAllListeners?(event?: string): this;
}

export type SpawnWorkerFn = (
  command: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
) => WorkerChildLike;

export interface LinuxBackendOptions {
  workerPath?: string;
  pythonBin?: string;
  forceEmbeddedFallback?: boolean;
  runtimeDir?: string;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  maxBackoffMs?: number;
  spawnWorker?: SpawnWorkerFn;
  execCommand?: ExecCommandFn;
  procRoot?: string;
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
}

export function resolveLinuxWorkerPath(opts?: {
  workerPath?: string;
  forceEmbeddedFallback?: boolean;
  runtimeDir?: string;
  env?: Record<string, string | undefined>;
  existsFn?: (p: string) => boolean;
}): { path: string; staged: boolean } {
  const checkExists = opts?.existsFn ?? existsSync;
  const envMap = opts?.env ?? process.env;

  if (!opts?.forceEmbeddedFallback) {
    const candidates: string[] = [];
    if (opts?.workerPath) candidates.push(opts.workerPath);
    if (envMap.ANCILLA_LINUX_WORKER_PATH) candidates.push(envMap.ANCILLA_LINUX_WORKER_PATH);
    candidates.push(join(__dirname, "linux_worker.py"));
    candidates.push(join(__dirname, "../../../../packages/server/src/machine/backends/linux_worker.py"));
    candidates.push(join(__dirname, "../../../../src/machine/backends/linux_worker.py"));
    candidates.push(join(process.cwd(), "packages/server/src/machine/backends/linux_worker.py"));
    candidates.push(join(process.cwd(), "src/machine/backends/linux_worker.py"));

    for (const candidate of candidates) {
      if (candidate && checkExists(candidate)) {
        return { path: candidate, staged: false };
      }
    }
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const baseDir = opts?.runtimeDir || envMap.XDG_RUNTIME_DIR || os.tmpdir();
  const stageDir = join(baseDir, `ancilla-machine-${uid}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  chmodSync(stageDir, 0o700);
  const hash12 = createHash("sha256").update(EMBEDDED_LINUX_WORKER_PY).digest("hex").slice(0, 12);
  const targetPath = join(stageDir, `linux_worker-${hash12}.py`);
  const needsWrite = !existsSync(targetPath) || readFileSync(targetPath, "utf8") !== EMBEDDED_LINUX_WORKER_PY;
  if (needsWrite) {
    writeFileSync(targetPath, EMBEDDED_LINUX_WORKER_PY, { encoding: "utf8", mode: 0o600 });
  }
  chmodSync(targetPath, 0o600);
  return { path: targetPath, staged: true };
}

async function defaultExecCommand(
  file: string,
  args: string[],
  opts?: {
    env?: NodeJS.ProcessEnv;
    input?: string;
    encoding?: BufferEncoding | "buffer";
    timeoutMs?: number;
    maxBuffer?: number;
    detached?: boolean;
  },
): Promise<ExecCommandResult & { pid?: number }> {
  if (opts?.detached) {
    return await new Promise((resolve, reject) => {
      const child = nodeSpawn(file, args, {
        env: opts.env ?? buildScrubbedEnv(),
        detached: true,
        stdio: "ignore",
      });
      let settled = false;
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          const pid = child.pid;
          child.unref();
          resolve({ stdout: "", stderr: "", exitCode: 0, pid });
        }
      });
    });
  }

  try {
    const res = await execFileAsync(file, args, {
      env: opts?.env ?? buildScrubbedEnv(),
      encoding: opts?.encoding === "buffer" ? "buffer" : (opts?.encoding ?? "utf8"),
      timeout: opts?.timeoutMs ?? 8000,
      maxBuffer: opts?.maxBuffer ?? 16 * 1024 * 1024,
    });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; code?: number | string };
    if (typeof e.code === "number") {
      return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: e.code };
    }
    throw err;
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  abortHandler?: () => void;
  signal?: AbortSignal;
}

export class LinuxMachineBackend implements MachineBackend {
  readonly name = "linux";

  private readonly opts: LinuxBackendOptions;
  private readonly spawnWorkerFn: SpawnWorkerFn;
  private readonly execCommandFn: ExecCommandFn;
  private readonly procRoot: string;
  private readonly nowMsFn: () => number;

  private worker: WorkerChildLike | null = null;
  private workerStartPromise: Promise<void> | null = null;
  private workerReadyAt = 0;
  private crashCount = 0;
  private disposed = false;
  private nextReqId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private stdoutBuf = "";
  private workerStderrTail = "";
  private cachedCapabilities: MachineBackendCapabilities | null = null;

  private frameSeq = 0;
  private axSeq = 0;
  private tableEpoch = 1;
  private cachedDisplays: DisplayInfo[] = [];
  private readonly lastAxSnapshotByWindow = new Map<string, AxSnapshot>();
  private readonly lastAxHashByTable = new Map<string, { filterKey: string; hash: string }>();

  private readonly heldButtons = new Set<MouseButton>();
  private dragOrigin: Point | null = null;
  private readonly heldKeys: string[] = [];
  private passwdCache: Map<number, string> | null = null;

  constructor(opts: LinuxBackendOptions = {}) {
    this.opts = opts;
    this.spawnWorkerFn =
      opts.spawnWorker ??
      ((cmd, args, spawnOpts) => nodeSpawn(cmd, args, spawnOpts) as unknown as ChildProcess as unknown as WorkerChildLike);
    this.execCommandFn = opts.execCommand ?? defaultExecCommand;
    this.procRoot = opts.procRoot ?? "/proc";
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
  }

  private getEnv(): Record<string, string | undefined> {
    return this.opts.env ?? process.env;
  }

  private async ensureWorker(): Promise<void> {
    if (this.disposed) {
      throw new Error("LinuxMachineBackend has been disposed");
    }
    if (this.worker && this.worker.exitCode === null) {
      return;
    }
    if (this.workerStartPromise) {
      return await this.workerStartPromise;
    }

    const startPromise = (async () => {
      if (this.crashCount > 0) {
        const maxBackoff = this.opts.maxBackoffMs ?? 5000;
        const delayMs = Math.min(maxBackoff, 100 * 2 ** (this.crashCount - 1));
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (this.disposed) {
        throw new Error("LinuxMachineBackend has been disposed");
      }

      const resolved = resolveLinuxWorkerPath({
        workerPath: this.opts.workerPath,
        forceEmbeddedFallback: this.opts.forceEmbeddedFallback,
        runtimeDir: this.opts.runtimeDir,
        env: this.getEnv(),
      });
      const pythonBin = this.opts.pythonBin ?? "python3";
      const childEnv = buildScrubbedEnv(this.opts.env);
      childEnv.NO_AT_BRIDGE = this.opts.env?.NO_AT_BRIDGE ?? "1";
      const child = this.spawnWorkerFn(pythonBin, ["-u", resolved.path], {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });

      this.worker = child;
      this.stdoutBuf = "";
      this.workerStderrTail = "";

      await new Promise<void>((resolve, reject) => {
        const startupMs = this.opts.startupTimeoutMs ?? 10000;
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
            reject(new Error(`Linux worker startup timed out after ${startupMs}ms (${this.workerStderrTail.trim()})`));
          }
        }, startupMs);

        const cleanupStartup = () => {
          clearTimeout(timer);
        };

        child.stderr?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          this.workerStderrTail = (this.workerStderrTail + text).slice(-2048);
        });

        child.stdout?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          this.stdoutBuf += text;
          while (true) {
            const nl = this.stdoutBuf.indexOf("\n");
            if (nl < 0) break;
            const line = this.stdoutBuf.slice(0, nl).trim();
            this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
            if (!line) continue;
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (msg.ready === true) {
              if (msg.capabilities && typeof msg.capabilities === "object") {
                this.cachedCapabilities = msg.capabilities as MachineBackendCapabilities;
              }
              this.workerReadyAt = this.nowMsFn();
              if (!settled) {
                settled = true;
                cleanupStartup();
                resolve();
              }
              continue;
            }
            const id = typeof msg.id === "number" ? msg.id : -1;
            const rpc = this.pending.get(id);
            if (!rpc) continue;
            this.pending.delete(id);
            clearTimeout(rpc.timer);
            if (rpc.abortHandler && rpc.signal) {
              rpc.signal.removeEventListener("abort", rpc.abortHandler);
            }
            if (msg.ok) {
              rpc.resolve(msg.result);
            } else {
              const errObj = (msg.error ?? {}) as { message?: string; code?: string };
              const err = new Error(errObj.message || "Linux worker error");
              (err as Error & { code?: string }).code = errObj.code;
              rpc.reject(err);
            }
          }
        });

        child.on("error", (err) => {
          this.handleWorkerExit(child, null, err.message);
          if (!settled) {
            settled = true;
            cleanupStartup();
            reject(err);
          }
        });

        child.on("exit", (code, sig) => {
          const reason = `Linux worker exited (code=${code}, signal=${sig})`;
          this.handleWorkerExit(child, code, reason);
          if (!settled) {
            settled = true;
            cleanupStartup();
            reject(new Error(`${reason}: ${this.workerStderrTail.trim()}`));
          }
        });
      });
    })();

    this.workerStartPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.workerStartPromise === startPromise) {
        this.workerStartPromise = null;
      }
    }
  }

  private handleWorkerExit(child: WorkerChildLike, _code: number | null, reason: string): void {
    if (this.worker === child) {
      this.worker = null;
    }
    if (!this.disposed) {
      const uptime = this.workerReadyAt > 0 ? this.nowMsFn() - this.workerReadyAt : 0;
      if (uptime > 10_000) {
        this.crashCount = 1;
      } else {
        this.crashCount += 1;
      }
    }
    for (const [id, rpc] of this.pending.entries()) {
      clearTimeout(rpc.timer);
      if (rpc.abortHandler && rpc.signal) {
        rpc.signal.removeEventListener("abort", rpc.abortHandler);
      }
      rpc.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private async waitForWorker(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("aborted");
    }
    if (!signal) {
      await this.ensureWorker();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      this.ensureWorker().then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async callWorker<T = Record<string, unknown>>(
    op: string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    if (opts?.signal?.aborted) {
      throw new Error("aborted");
    }
    await this.waitForWorker(opts?.signal);
    if (opts?.signal?.aborted) {
      throw new Error("aborted");
    }
    const w = this.worker;
    if (!w || !w.stdin || w.exitCode !== null) {
      throw new Error("Linux worker is not running");
    }
    const id = this.nextReqId++;
    const timeoutMs = opts?.timeoutMs ?? this.opts.requestTimeoutMs ?? 15_000;

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (abortHandler && opts?.signal) {
          opts.signal.removeEventListener("abort", abortHandler);
        }
        reject(new Error(`Linux worker op '${op}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      let abortHandler: (() => void) | undefined;
      if (opts?.signal) {
        abortHandler = () => {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new Error("aborted"));
        };
        opts.signal.addEventListener("abort", abortHandler, { once: true });
      }

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        abortHandler,
        signal: opts?.signal,
      });

      const line = `${JSON.stringify({ id, op, params })}\n`;
      try {
        w.stdin!.write(line);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (abortHandler && opts?.signal) {
          opts.signal.removeEventListener("abort", abortHandler);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getCapabilities(): Promise<MachineBackendCapabilities> {
    try {
      const caps = await this.callWorker<MachineBackendCapabilities>("capabilities");
      this.cachedCapabilities = caps;
      return caps;
    } catch (err) {
      const env = this.getEnv();
      const displayServer: "x11" | "wayland" = env.WAYLAND_DISPLAY ? "wayland" : "x11";
      return (
        this.cachedCapabilities ?? {
          ax: false,
          hid: false,
          screenCapture: false,
          clipboard: false,
          windowManage: false,
          multiDisplay: false,
          displayServer,
          degradedReasons: [err instanceof Error ? err.message : "worker_unavailable"],
        }
      );
    }
  }

  async listDisplays(): Promise<DisplayInfo[]> {
    const res = await this.callWorker<{ displays: DisplayInfo[] }>("list_displays");
    this.cachedDisplays = (res.displays ?? []).map((d) => ({
      ...d,
      bounds: { ...d.bounds },
      ...(d.workArea ? { workArea: { ...d.workArea } } : {}),
    }));
    return this.cachedDisplays.map((d) => ({ ...d, bounds: { ...d.bounds } }));
  }

  private async resolveDisplay(displayId?: string): Promise<DisplayInfo> {
    const displays = this.cachedDisplays.length > 0 ? this.cachedDisplays : await this.listDisplays();
    if (displays.length === 0) {
      throw new Error("No displays available");
    }
    if (displayId) {
      const match = displays.find((d) => d.id === displayId);
      if (match) return match;
    }
    return displays.find((d) => d.primary) ?? displays[0]!;
  }

  async observeScreen(opts: ObserveScreenOptions): Promise<ScreenObservation> {
    const displays = await this.listDisplays();
    const display = (opts.displayId ? displays.find((d) => d.id === opts.displayId) : undefined) ??
      displays.find((d) => d.primary) ??
      displays[0];
    if (!display) {
      throw new Error("No active display available for observeScreen");
    }

    const pxPerPtX = display.width / Math.max(1e-6, display.bounds.width);
    const pxPerPtY = display.height / Math.max(1e-6, display.bounds.height);
    const ptPerPxX = display.bounds.width / Math.max(1, display.width);
    const ptPerPxY = display.bounds.height / Math.max(1, display.height);

    let capX = display.bounds.x;
    let capY = display.bounds.y;
    let capW = Math.max(1, Math.round(display.bounds.width));
    let capH = Math.max(1, Math.round(display.bounds.height));
    let regionPt: Rect | undefined;

    if (opts.region) {
      const r = opts.region;
      if (
        !Number.isFinite(r.x) ||
        !Number.isFinite(r.y) ||
        !Number.isFinite(r.width) ||
        !Number.isFinite(r.height) ||
        r.width <= 0 ||
        r.height <= 0
      ) {
        throw new PerceptionError(
          "INVALID_INSPECT_RECT",
          "observeScreen region width and height must be positive finite numbers",
        );
      }

      let frameRegion: Rect;
      if (opts.coordSpace === "norm1000") {
        frameRegion = norm1000RectToFrame(r, display.width, display.height);
      } else if (opts.coordSpace === "display") {
        frameRegion = {
          x: r.x * pxPerPtX,
          y: r.y * pxPerPtY,
          width: r.width * pxPerPtX,
          height: r.height * pxPerPtY,
        };
      } else if (opts.coordSpace === "global") {
        frameRegion = {
          x: (r.x - display.bounds.x) * pxPerPtX,
          y: (r.y - display.bounds.y) * pxPerPtY,
          width: r.width * pxPerPtX,
          height: r.height * pxPerPtY,
        };
      } else {
        frameRegion = { ...r };
      }

      const x0 = Math.max(0, Math.floor(frameRegion.x));
      const y0 = Math.max(0, Math.floor(frameRegion.y));
      const x1 = Math.min(display.width, Math.ceil(frameRegion.x + frameRegion.width));
      const y1 = Math.min(display.height, Math.ceil(frameRegion.y + frameRegion.height));
      const cw = x1 - x0;
      const ch = y1 - y0;
      if (cw <= 0 || ch <= 0) {
        throw new PerceptionError("INVALID_INSPECT_RECT", "observeScreen region lies outside the frame bounds");
      }

      regionPt = {
        x: x0 * ptPerPxX,
        y: y0 * ptPerPxY,
        width: cw * ptPerPxX,
        height: ch * ptPerPxY,
      };
      capX = Math.round(display.bounds.x + regionPt.x);
      capY = Math.round(display.bounds.y + regionPt.y);
      capW = Math.max(1, Math.round(regionPt.width));
      capH = Math.max(1, Math.round(regionPt.height));
    }

    const format = opts.format ?? "png";
    const includeImage = opts.includeImage !== false;
    const workerRes = await this.callWorker<{
      width: number;
      height: number;
      bufferBase64: string;
      mimeType: ScreenObservation["mimeType"];
    }>("observe_screen", {
      x: capX,
      y: capY,
      width: capW,
      height: capH,
      format,
      quality: opts.quality ?? 80,
      maxWidth: opts.maxWidth,
      includeImage,
      cursor: opts.cursor !== false,
    });

    const buffer = includeImage && workerRes.bufferBase64 ? Buffer.from(workerRes.bufferBase64, "base64") : Buffer.alloc(0);
    const mimeType: ScreenObservation["mimeType"] =
      !includeImage
        ? "image/png"
        : format === "raw"
          ? "application/octet-stream"
          : format === "jpeg"
            ? "image/jpeg"
            : "image/png";

    let rawRgba: Uint8Array | undefined;
    let rawWidth: number | undefined;
    let rawHeight: number | undefined;
    if (includeImage && buffer.length > 0) {
      if (format === "raw") {
        rawRgba = new Uint8Array(buffer);
        rawWidth = workerRes.width;
        rawHeight = workerRes.height;
      } else if (format === "png") {
        const decoded = decodePng(buffer);
        rawRgba = decoded.data;
        rawWidth = decoded.width;
        rawHeight = decoded.height;
      }
    }

    return {
      buffer,
      mimeType,
      width: workerRes.width,
      height: workerRes.height,
      display: { ...display, bounds: { ...display.bounds } },
      displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
      scale: display.scaleFactor,
      capturedAt: this.nowMsFn(),
      seq: ++this.frameSeq,
      ...(rawRgba ? { rawRgba, rawWidth, rawHeight } : {}),
      ...(regionPt !== undefined ? { regionPt } : {}),
    };
  }

  async listWindows(): Promise<WindowInfo[]> {
    const res = await this.callWorker<{ windows: WindowInfo[] }>("list_windows");
    const wins = res.windows ?? [];
    for (const w of wins) {
      if (w.pid > 0 && (w.startTime === undefined || w.startTime === null)) {
        const st = await this.readProcStartTimeMs(w.pid);
        if (st !== undefined) w.startTime = st;
      }
    }
    return wins;
  }

  async queryAccessibility(opts: AxQueryOptions): Promise<AxSnapshot> {
    const windows = await this.listWindows();
    let win: WindowInfo | undefined;
    if (opts.windowId) {
      win = windows.find((w) => w.id.toLowerCase() === opts.windowId!.toLowerCase());
    } else if (opts.pid !== undefined) {
      win = windows.find((w) => w.pid === opts.pid && w.visible);
    } else {
      win = windows.find((w) => w.focused && w.visible) ?? windows.find((w) => w.visible);
    }

    const tableId = `ax-${this.tableEpoch}-${win?.id ?? "desktop"}`;
    const includeStatic = opts.includeStatic ?? !opts.actionableOnly;
    const filterKey = JSON.stringify({
      role: opts.role?.trim().toLowerCase() ?? null,
      name: opts.name?.trim().toLowerCase() ?? null,
      actionableOnly: Boolean(opts.actionableOnly),
      includeStatic,
      maxElements: opts.maxElements ?? null,
      clipToFrame: opts.clipToFrame ?? null,
    });
    const lastEntry = this.lastAxHashByTable.get(tableId);
    const prevHash =
      opts.prevHash !== undefined
        ? opts.prevHash
        : lastEntry?.filterKey === filterKey
          ? lastEntry.hash
          : undefined;

    const workerAx = await this.callWorker<{
      unavailable?: boolean;
      reason?: string;
      app?: string;
      pid?: number;
      windowTitle?: string;
      elements?: AxElement[];
    }>(
      "query_ax",
      {
        windowId: win?.id ?? opts.windowId,
        pid: win?.pid ?? opts.pid,
        windowTitle: win?.title,
        appName: win?.appName,
        tableId,
      },
      { timeoutMs: this.opts.requestTimeoutMs ?? 30_000 },
    );

    const resolvedPid = win?.pid || workerAx.pid || 0;
    const startTime =
      win?.startTime ?? (resolvedPid > 0 ? (await this.readProcStartTimeMs(resolvedPid)) ?? 0 : 0);
    const rawElements = workerAx.elements ?? [];

    const hasElementFilter = Boolean(opts.role || opts.name || opts.actionableOnly);
    let elementsForSnapshot: AxElement[];
    let suppressedFromFull = 0;
    if (hasElementFilter) {
      const { safe, suppressedCount } = filterSecureAxTree(rawElements);
      suppressedFromFull = suppressedCount;
      const roleLow = opts.role?.trim().toLowerCase();
      const roleNorm = opts.role ? normalizeAxRole(opts.role) : null;
      const nameLow = opts.name?.trim().toLowerCase();
      elementsForSnapshot = safe.filter((el) => {
        if (opts.actionableOnly && !isAxElementActionable(el)) return false;
        if (roleLow && el.role.toLowerCase() !== roleLow && normalizeAxRole(el.role) !== roleNorm) return false;
        if (nameLow && !el.name.toLowerCase().includes(nameLow)) return false;
        return true;
      });
    } else {
      elementsForSnapshot = rawElements;
    }

    const snapshot = buildAxSnapshot({
      app: win?.appName || workerAx.app || "Desktop",
      pid: resolvedPid,
      startTime,
      windowId: win?.id ?? opts.windowId,
      windowTitle: win?.title ?? workerAx.windowTitle,
      tableId,
      seq: ++this.axSeq,
      elements: elementsForSnapshot,
      windows,
      maxElements: opts.maxElements,
      prevHash,
      prevTableId: opts.prevTableId,
      includeStatic,
      clipToFrame: opts.clipToFrame,
    });

    if (hasElementFilter && suppressedFromFull > 0) {
      snapshot.suppressedSensitiveCount = suppressedFromFull;
      snapshot.textTable = formatAxTable(snapshot);
    }

    if (win) {
      this.lastAxSnapshotByWindow.set(win.id, snapshot);
    }
    this.lastAxSnapshotByWindow.set(tableId, snapshot);
    this.lastAxHashByTable.set(tableId, { filterKey, hash: snapshot.hash });
    return snapshot;
  }

  private async resolveActionGlobalPoint(
    x: number,
    y: number,
    coordSpace?: CoordSpace,
    displayId?: string,
  ): Promise<Point> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new PerceptionError("INVALID_COORDINATE", `Invalid coordinate (${x}, ${y})`);
    }
    const space: CoordSpace = coordSpace ?? (displayId ? "frame" : "global");
    if (space === "global") {
      return { x, y };
    }
    const display = await this.resolveDisplay(displayId);
    if (space === "display") {
      return { x: display.bounds.x + x, y: display.bounds.y + y };
    }
    if (space === "norm1000") {
      const fp = norm1000ToFrame(x, y, display.width, display.height);
      return frameToGlobal(fp.x, fp.y, display.width, display.height, display);
    }
    return frameToGlobal(x, y, display.width, display.height, display);
  }

  private async verifyTargetBind(
    bind?: ProcessBind,
  ): Promise<{ ok: true } | { ok: false; errorCode: string; error: string }> {
    if (!bind) return { ok: true };
    const proc = await this.inspectProcess(bind.pid);
    if (!proc || proc.startTime === undefined || proc.startTime !== bind.startTime) {
      return {
        ok: false,
        errorCode: "stale_target",
        error: `Bound process pid=${bind.pid} startTime=${bind.startTime} is no longer active`,
      };
    }
    if (bind.windowId) {
      const wins = await this.listWindows();
      const win = wins.find(
        (w) => w.id.toLowerCase() === bind.windowId!.toLowerCase() && w.visible && !w.minimized,
      );
      if (!win || win.pid !== bind.pid || (win.startTime !== undefined && win.startTime !== bind.startTime)) {
        return {
          ok: false,
          errorCode: "off_target_window",
          error: `Bound window ${bind.windowId} is missing or mismatched`,
        };
      }
    }
    return { ok: true };
  }

  private toWindowSummary(win?: WindowInfo): WindowSummary | undefined {
    if (!win) return undefined;
    return {
      id: win.id,
      title: win.title,
      appName: win.appName,
      pid: win.pid,
      ...(win.startTime !== undefined ? { startTime: win.startTime } : {}),
      bounds: { ...win.bounds },
    };
  }

  async executeGuiAction(
    action: GuiAction,
    opts?: { targetBind?: ProcessBind; axOnly?: boolean; signal?: AbortSignal },
  ): Promise<BackendActionResult> {
    if (opts?.signal?.aborted) {
      return { ok: false, action: action.kind, errorCode: "aborted", error: "Action aborted" };
    }

    const bindCheck = await this.verifyTargetBind(opts?.targetBind);
    if (!bindCheck.ok) {
      return { ok: false, action: action.kind, errorCode: bindCheck.errorCode, error: bindCheck.error };
    }

    if (action.kind === "ax_press" || action.kind === "ax_type" || action.kind === "ax_focus") {
      const wins = await this.listWindows();
      const focusedWin = wins.find((w) => w.focused && w.visible) ?? wins.find((w) => w.visible);
      let snapshot: AxSnapshot | undefined;
      if (action.tableId) {
        snapshot = this.lastAxSnapshotByWindow.get(action.tableId);
      }
      if (!snapshot && focusedWin) {
        snapshot = this.lastAxSnapshotByWindow.get(focusedWin.id);
      }
      if (!snapshot) {
        snapshot = await this.queryAccessibility({ windowId: focusedWin?.id });
      }
      if (action.tableId && action.tableId !== snapshot.tableId) {
        return { ok: false, action: action.kind, tier: "ax", errorCode: "stale_target", error: "AX tableId mismatch" };
      }

      const axEl = snapshot.elements.find((e) => e.ref === action.ref);
      if (!axEl) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "stale_target",
          error: `Element #${action.ref} not found or suppressed`,
        };
      }
      if (isPasswordOrSecureElement(axEl)) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "secure_element_blocked",
          error: "Secure element interaction blocked",
        };
      }
      if (!axEl.enabled) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "element_disabled",
          error: `Element #${action.ref} is disabled`,
        };
      }
      if (opts?.axOnly && !axEl.actionable) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "ax_focus_failed",
          error: `Element #${action.ref} is not actionable in axOnly mode`,
        };
      }

      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "ax_action",
        {
          kind: action.kind,
          tableId: snapshot.tableId,
          nodeId: axEl.nodeId,
          ref: action.ref,
          axOnly: Boolean(opts?.axOnly),
          ...(action.kind === "ax_type"
            ? { text: action.text, clearFirst: Boolean(action.clearFirst), submit: Boolean(action.submit) }
            : {}),
        },
        { signal: opts?.signal },
      );

      if (!res.ok) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: res.errorCode ?? "ax_focus_failed",
          error: res.error ?? "AX action failed",
        };
      }

      const elSummary: AxElementSummary = {
        ref: axEl.ref,
        role: axEl.role,
        name: axEl.name,
        bounds: { ...axEl.bounds },
      };
      return {
        ok: true,
        action: action.kind,
        tier: "ax",
        activeWindow: this.toWindowSummary(focusedWin),
        focusedElement: elSummary,
        changedRect: { ...axEl.bounds },
        ...(snapshot.pid > 0
          ? {
              targetBound: {
                pid: snapshot.pid,
                startTime: snapshot.startTime,
                ...(snapshot.windowId ? { windowId: snapshot.windowId } : {}),
                appName: snapshot.app,
              },
            }
          : {}),
      };
    }

    if (action.kind === "release_all") {
      await this.releaseAll();
      return { ok: true, action: "release_all", tier: "hid" };
    }

    if (action.kind === "move") {
      const pt = await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId);
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_move",
        { x: pt.x, y: pt.y },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: "move", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    if (action.kind === "click" || action.kind === "double_click") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const button: MouseButton = action.button ?? "left";
      const count = action.kind === "double_click" ? 2 : (action.count ?? 1);
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_click",
        {
          ...(pt ? { x: pt.x, y: pt.y } : {}),
          button,
          count,
          modifiers: action.kind === "click" ? (action.modifiers ?? []) : [],
        },
        { signal: opts?.signal },
      );
      return {
        ok: Boolean(res.ok),
        action: action.kind,
        tier: "hid",
        errorCode: res.errorCode,
        error: res.error,
      };
    }

    if (action.kind === "hold_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const button: MouseButton = action.button ?? "left";
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_hold_mouse",
        { ...(pt ? { x: pt.x, y: pt.y } : {}), button },
        { signal: opts?.signal },
      );
      if (res.ok) {
        this.heldButtons.add(button);
        if (!this.dragOrigin && pt) {
          this.dragOrigin = { ...pt };
        }
      }
      return { ok: Boolean(res.ok), action: "hold_mouse", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    if (action.kind === "release_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const button: MouseButton = action.button ?? "left";
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_release_mouse",
        { ...(pt ? { x: pt.x, y: pt.y } : {}), button },
        { signal: opts?.signal },
      );
      this.heldButtons.delete(button);
      if (this.heldButtons.size === 0) {
        this.dragOrigin = null;
      }
      return { ok: Boolean(res.ok), action: "release_mouse", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    if (action.kind === "drag") {
      const fromPt = await this.resolveActionGlobalPoint(action.fromX, action.fromY, action.coordSpace, action.displayId);
      const toPt = await this.resolveActionGlobalPoint(action.toX, action.toY, action.coordSpace, action.displayId);
      const button: MouseButton = action.button ?? "left";
      const steps = Math.max(2, Math.min(60, Math.round(action.steps ?? 10)));
      const durationMs = Math.max(0, action.durationMs ?? 120);
      const stepDelayMs = durationMs > 0 ? durationMs / steps : 0;

      const abortableSleep = async (ms: number): Promise<boolean> => {
        if (ms <= 0) return !opts?.signal?.aborted;
        if (opts?.signal?.aborted) return false;
        return await new Promise<boolean>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
          };
          const timer = setTimeout(() => {
            opts?.signal?.removeEventListener("abort", onAbort);
            resolve(true);
          }, ms);
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      };

      const abortedResult = (): BackendActionResult => ({
        ok: false,
        action: "drag",
        tier: "hid",
        errorCode: "aborted",
        error: "Action aborted",
      });

      try {
        if (opts?.signal?.aborted) return abortedResult();
        const moveStart = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
          "hid_move",
          { x: fromPt.x, y: fromPt.y },
          { signal: opts?.signal },
        );
        if (!moveStart.ok) {
          return { ok: false, action: "drag", tier: "hid", errorCode: moveStart.errorCode, error: moveStart.error };
        }
        if (opts?.signal?.aborted) return abortedResult();

        this.heldButtons.add(button);
        this.dragOrigin = { ...fromPt };
        const holdRes = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
          "hid_hold_mouse",
          { x: fromPt.x, y: fromPt.y, button },
          { signal: opts?.signal },
        );
        if (!holdRes.ok) {
          this.heldButtons.delete(button);
          if (this.heldButtons.size === 0) this.dragOrigin = null;
          return { ok: false, action: "drag", tier: "hid", errorCode: holdRes.errorCode, error: holdRes.error };
        }

        for (let i = 1; i <= steps; i += 1) {
          if (opts?.signal?.aborted) return abortedResult();
          const t = i / steps;
          const cx = fromPt.x + (toPt.x - fromPt.x) * t;
          const cy = fromPt.y + (toPt.y - fromPt.y) * t;
          const stepRes = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
            "hid_move",
            { x: cx, y: cy },
            { signal: opts?.signal },
          );
          if (!stepRes.ok) {
            return { ok: false, action: "drag", tier: "hid", errorCode: stepRes.errorCode, error: stepRes.error };
          }
          if (!(await abortableSleep(stepDelayMs))) {
            return abortedResult();
          }
        }

        if (opts?.signal?.aborted) return abortedResult();
        const relRes = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
          "hid_release_mouse",
          { x: toPt.x, y: toPt.y, button },
          { signal: opts?.signal },
        );
        if (!relRes.ok) {
          return { ok: false, action: "drag", tier: "hid", errorCode: relRes.errorCode, error: relRes.error };
        }
        this.heldButtons.delete(button);
        if (this.heldButtons.size === 0) this.dragOrigin = null;

        return {
          ok: true,
          action: "drag",
          tier: "hid",
          changedRect: {
            x: Math.min(fromPt.x, toPt.x),
            y: Math.min(fromPt.y, toPt.y),
            width: Math.max(1, Math.abs(toPt.x - fromPt.x)),
            height: Math.max(1, Math.abs(toPt.y - fromPt.y)),
          },
        };
      } catch (err) {
        if (opts?.signal?.aborted || (err instanceof Error && err.message === "aborted")) {
          return abortedResult();
        }
        throw err;
      }
    }

    if (action.kind === "scroll") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_scroll",
        {
          ...(pt ? { x: pt.x, y: pt.y } : {}),
          dx: action.dx ?? 0,
          dy: action.dy ?? 0,
          clicks: action.clicks ?? 1,
        },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: "scroll", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    if (action.kind === "type_text") {
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_type_text",
        {
          text: action.text,
          pasteFastPath: Boolean(action.pasteFastPath),
          clearFirst: Boolean(action.clearFirst),
          submit: Boolean(action.submit),
        },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: "type_text", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    if (action.kind === "press_key") {
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_press_key",
        {
          key: action.key,
          modifiers: action.modifiers ?? [],
          repeat: action.repeat ?? 1,
        },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: "press_key", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    if (action.kind === "hold_key") {
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_hold_key",
        { key: action.key },
        { signal: opts?.signal },
      );
      if (res.ok && !this.heldKeys.includes(action.key)) {
        this.heldKeys.push(action.key);
      }
      return { ok: Boolean(res.ok), action: "hold_key", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    if (action.kind === "release_key") {
      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "hid_release_key",
        { key: action.key },
        { signal: opts?.signal },
      );
      const idx = this.heldKeys.lastIndexOf(action.key);
      if (idx >= 0) this.heldKeys.splice(idx, 1);
      return { ok: Boolean(res.ok), action: "release_key", tier: "hid", errorCode: res.errorCode, error: res.error };
    }

    return { ok: false, action: "unknown", errorCode: "unsupported_action", error: "Unsupported GUI action" };
  }

  async releaseAll(opts?: { dragOrigin?: Point }): Promise<void> {
    const origin = opts?.dragOrigin ?? (this.heldButtons.size > 0 ? this.dragOrigin : null);
    const trackedButtons = [...this.heldButtons];
    const trackedKeys = [...this.heldKeys];
    this.heldButtons.clear();
    this.dragOrigin = null;
    this.heldKeys.length = 0;

    await this.callWorker("hid_release_all", {
      ...(origin ? { dragOrigin: origin } : {}),
      ...(trackedButtons.length > 0 ? { buttons: trackedButtons } : {}),
      ...(trackedKeys.length > 0 ? { keys: trackedKeys } : {}),
    });
  }

  async manageWindow(cmd: WindowCommand): Promise<WindowInfo | { ok: boolean }> {
    if (cmd.op === "focus") {
      return await this.callWorker<WindowInfo | { ok: boolean }>("manage_window", {
        op: "focus",
        ...(cmd.windowId !== undefined ? { windowId: cmd.windowId } : {}),
        ...(cmd.title !== undefined ? { title: cmd.title } : {}),
        ...(cmd.pid !== undefined ? { pid: cmd.pid } : {}),
        ...(cmd.appName !== undefined ? { appName: cmd.appName } : {}),
      });
    }

    if (cmd.op === "move_resize") {
      const space: CoordSpace = cmd.coordSpace ?? "global";
      if (cmd.x !== undefined && !Number.isFinite(cmd.x)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} x: ${cmd.x}`);
      }
      if (cmd.y !== undefined && !Number.isFinite(cmd.y)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} y: ${cmd.y}`);
      }
      if (cmd.width !== undefined && (!Number.isFinite(cmd.width) || cmd.width <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} width: ${cmd.width}`);
      }
      if (cmd.height !== undefined && (!Number.isFinite(cmd.height) || cmd.height <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} height: ${cmd.height}`);
      }

      const wins = await this.listWindows();
      const win = wins.find((w) => w.id.toLowerCase() === cmd.windowId.toLowerCase());
      if (!win) return { ok: false };

      const display = await this.resolveDisplay(win.displayId);
      const ptPerPxX = display.bounds.width / Math.max(1, display.width);
      const ptPerPxY = display.bounds.height / Math.max(1, display.height);

      let newX = win.bounds.x;
      let newY = win.bounds.y;
      let newW = win.bounds.width;
      let newH = win.bounds.height;

      if (space === "norm1000") {
        if (cmd.x !== undefined) newX = display.bounds.x + norm1000ToAxis(cmd.x, display.width) * ptPerPxX;
        if (cmd.y !== undefined) newY = display.bounds.y + norm1000ToAxis(cmd.y, display.height) * ptPerPxY;
        if (cmd.width !== undefined) {
          newW = Math.max(1, Math.round((Math.max(0, Math.min(1000, cmd.width)) / 1000) * display.bounds.width));
        }
        if (cmd.height !== undefined) {
          newH = Math.max(1, Math.round((Math.max(0, Math.min(1000, cmd.height)) / 1000) * display.bounds.height));
        }
      } else if (space === "frame") {
        if (cmd.x !== undefined) newX = display.bounds.x + cmd.x * ptPerPxX;
        if (cmd.y !== undefined) newY = display.bounds.y + cmd.y * ptPerPxY;
        if (cmd.width !== undefined) newW = Math.max(1, cmd.width * ptPerPxX);
        if (cmd.height !== undefined) newH = Math.max(1, cmd.height * ptPerPxY);
      } else if (space === "display") {
        if (cmd.x !== undefined) newX = display.bounds.x + cmd.x;
        if (cmd.y !== undefined) newY = display.bounds.y + cmd.y;
        if (cmd.width !== undefined) newW = cmd.width;
        if (cmd.height !== undefined) newH = cmd.height;
      } else {
        if (cmd.x !== undefined) newX = cmd.x;
        if (cmd.y !== undefined) newY = cmd.y;
        if (cmd.width !== undefined) newW = cmd.width;
        if (cmd.height !== undefined) newH = cmd.height;
      }

      return await this.callWorker<WindowInfo | { ok: boolean }>("manage_window", {
        op: "move_resize",
        windowId: win.id,
        x: newX,
        y: newY,
        width: newW,
        height: newH,
      });
    }

    if (cmd.op === "state") {
      return await this.callWorker<WindowInfo | { ok: boolean }>("manage_window", {
        op: "state",
        windowId: cmd.windowId,
        state: cmd.state,
      });
    }

    return { ok: false };
  }

  async openTarget(
    target: string,
    opts?: { kind?: "app" | "url" | "auto"; args?: string[] },
  ): Promise<{ ok: boolean; pid?: number; title?: string; error?: string }> {
    const trimmed = target.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(target)) {
      return { ok: false, error: "invalid_target" };
    }
    for (const a of opts?.args ?? []) {
      if (/[\x00-\x1f\x7f]/.test(a)) {
        return { ok: false, error: "invalid_target" };
      }
    }

    const isWinDrivePath = /^[A-Za-z]:[\\/]/.test(trimmed);
    const isUncPath = /^\\\\/.test(trimmed);
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
    const scheme = schemeMatch?.[1]?.toLowerCase() ?? "";
    if (scheme === "javascript" || scheme === "vbscript" || scheme === "data" || scheme === "file") {
      return { ok: false, error: "unsafe_url_scheme" };
    }
    const isUrl = opts?.kind === "url" || (!isWinDrivePath && !isUncPath && schemeMatch !== null && !trimmed.startsWith("/"));
    if (isUrl) {
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
        return { ok: false, error: "unsafe_url_scheme" };
      }
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: "invalid_target" };
      }
      if (parsed.protocol === "mailto:" && (/["'`\s]/.test(trimmed) || parsed.pathname.trim().length === 0)) {
        return { ok: false, error: "invalid_target" };
      }
      try {
        const res = await this.execCommandFn("xdg-open", [trimmed], {
          env: buildScrubbedEnv(this.opts.env),
          detached: true,
        });
        return { ok: res.exitCode === 0, ...(res.pid ? { pid: res.pid } : {}), title: trimmed };
      } catch {
        return { ok: false, error: "open_not_found" };
      }
    }

    try {
      const res = await this.execCommandFn(trimmed, opts?.args ?? [], {
        env: buildScrubbedEnv(this.opts.env),
        detached: true,
      });
      return { ok: res.exitCode === 0, ...(res.pid ? { pid: res.pid } : {}), title: trimmed };
    } catch {
      return { ok: false, error: "open_not_found" };
    }
  }

  async clipboardRead(kind: "text" | "image" | "auto" = "auto"): Promise<ClipboardContent> {
    const res = await this.callWorker<ClipboardContent>("clipboard_read", { kind });
    if (res.kind === "text" && typeof res.text === "string") {
      const { text, redacted } = redactSecrets(res.text);
      return {
        kind: "text",
        text,
        ...(redacted.length > 0 ? { redacted } : {}),
      };
    }
    if (res.kind === "image" && typeof res.imageBase64 === "string") {
      const decoded = decodePng(Buffer.from(res.imageBase64, "base64"));
      return {
        kind: "image",
        imageBase64: res.imageBase64,
        mimeType: "image/png",
        width: decoded.width,
        height: decoded.height,
      };
    }
    return { kind: "empty" };
  }

  async clipboardWrite(content: ClipboardWriteInput): Promise<{ ok: boolean }> {
    if (content.kind === "image") {
      const buf = Buffer.from(content.imageBase64, "base64");
      decodePng(buf);
    }
    const res = await this.callWorker<{ ok: boolean }>("clipboard_write", content as unknown as Record<string, unknown>);
    return { ok: Boolean(res.ok) };
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Native Node /proc + os + nvidia-smi OS introspection
  // -----------------------------------------------------------------------------------------------------------------

  private async readBootTimeSec(): Promise<number | null> {
    try {
      const statText = await fs.readFile(join(this.procRoot, "stat"), "utf8");
      const m = /^btime\s+(\d+)/m.exec(statText);
      return m ? Number(m[1]) : null;
    } catch {
      return null;
    }
  }

  private async readProcStartTimeMs(pid: number, btimeSec?: number | null): Promise<number | undefined> {
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    try {
      const [statRaw, btime] = await Promise.all([
        fs.readFile(join(this.procRoot, String(pid), "stat"), "utf8"),
        btimeSec !== undefined ? Promise.resolve(btimeSec) : this.readBootTimeSec(),
      ]);
      const rp = statRaw.lastIndexOf(")");
      if (rp < 0 || btime === null) return undefined;
      const fields = statRaw.slice(rp + 2).trim().split(/\s+/);
      const startTicks = Number(fields[19]);
      if (!Number.isFinite(startTicks)) return undefined;
      return Math.round((btime + startTicks / 100) * 1000);
    } catch {
      return undefined;
    }
  }

  private async getUidMap(): Promise<Map<number, string>> {
    if (this.passwdCache) return this.passwdCache;
    const map = new Map<number, string>();
    try {
      const raw = await fs.readFile("/etc/passwd", "utf8");
      for (const line of raw.split("\n")) {
        const parts = line.split(":");
        if (parts.length >= 3) {
          const uid = Number(parts[2]);
          if (Number.isInteger(uid)) map.set(uid, parts[0]!);
        }
      }
    } catch {
      /* ignore */
    }
    this.passwdCache = map;
    return map;
  }

  private async readSingleProcess(
    pid: number,
    btimeSec: number | null,
    totalTicks: number | null,
    uptimeSec: number,
    uidMap: Map<number, string>,
  ): Promise<ProcessInfo | null> {
    try {
      const pDir = join(this.procRoot, String(pid));
      const [statRaw, statusRaw, cmdlineRaw] = await Promise.all([
        fs.readFile(join(pDir, "stat"), "utf8"),
        fs.readFile(join(pDir, "status"), "utf8").catch(() => ""),
        fs.readFile(join(pDir, "cmdline"), "utf8").catch(() => ""),
      ]);
      const lp = statRaw.indexOf("(");
      const rp = statRaw.lastIndexOf(")");
      if (lp < 0 || rp < 0) return null;
      const name = statRaw.slice(lp + 1, rp);
      const fields = statRaw.slice(rp + 2).trim().split(/\s+/);
      const stateChar = fields[0] ?? "?";
      const ppid = Number(fields[1] ?? 0);
      const utime = Number(fields[11] ?? 0);
      const stime = Number(fields[12] ?? 0);
      const startTicks = Number(fields[19] ?? 0);
      const rssPages = Number(fields[21] ?? 0);

      const startTime =
        btimeSec !== null && Number.isFinite(startTicks)
          ? Math.round((btimeSec + startTicks / 100) * 1000)
          : undefined;
      const procElapsedSec = Math.max(0.1, uptimeSec - startTicks / 100);
      const cpuPct =
        totalTicks !== null && totalTicks > 0
          ? Number((((utime + stime) / 100 / procElapsedSec) * 100).toFixed(2))
          : undefined;
      const memoryBytes = Number.isFinite(rssPages) ? rssPages * 4096 : undefined;

      let user: string | undefined;
      const uidMatch = /^Uid:\s+(\d+)/m.exec(statusRaw);
      if (uidMatch) {
        const uid = Number(uidMatch[1]);
        user = uidMap.get(uid) ?? String(uid);
      }

      const cmd = cmdlineRaw ? cmdlineRaw.replace(/\0+/g, " ").trim() : name;
      const statusMap: Record<string, string> = {
        R: "running",
        S: "sleeping",
        D: "disk_sleep",
        Z: "zombie",
        T: "stopped",
        I: "idle",
      };

      return {
        pid,
        ppid,
        name,
        command: cmd || name,
        ...(user !== undefined ? { user } : {}),
        ...(cpuPct !== undefined ? { cpuPct } : {}),
        ...(memoryBytes !== undefined ? { memoryBytes } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
        status: statusMap[stateChar] ?? stateChar,
      };
    } catch {
      return null;
    }
  }

  async listProcesses(filter?: ProcessFilter): Promise<ProcessInfo[]> {
    const [entries, btimeSec, uidMap] = await Promise.all([
      fs.readdir(this.procRoot, { withFileTypes: true }),
      this.readBootTimeSec(),
      this.getUidMap(),
    ]);
    const pids = entries
      .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
      .map((e) => Number(e.name))
      .filter((pid) => (filter?.pid !== undefined ? pid === filter.pid : true));

    const uptimeSec = os.uptime();
    const results = await Promise.all(
      pids.map((pid) => this.readSingleProcess(pid, btimeSec, 1, uptimeSec, uidMap)),
    );
    let list = results.filter((p): p is ProcessInfo => p !== null);

    if (filter?.query) {
      const q = filter.query.toLowerCase();
      list = list.filter((p) => p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q));
    }
    if (filter?.user) {
      list = list.filter((p) => p.user === filter.user);
    }

    if (filter?.sortBy === "cpu") {
      list.sort((a, b) => (b.cpuPct ?? 0) - (a.cpuPct ?? 0));
    } else if (filter?.sortBy === "memory") {
      list.sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0));
    } else {
      list.sort((a, b) => a.pid - b.pid);
    }

    if (filter?.limit !== undefined && filter.limit > 0) {
      list = list.slice(0, filter.limit);
    }
    return list;
  }

  async inspectProcess(pid: number): Promise<ProcessInfo | null> {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const [btimeSec, uidMap] = await Promise.all([this.readBootTimeSec(), this.getUidMap()]);
    return await this.readSingleProcess(pid, btimeSec, 1, os.uptime(), uidMap);
  }

  async signalProcess(pid: number, signal: string): Promise<{ ok: boolean; error?: string }> {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      return { ok: false, error: "protected_pid" };
    }
    const sig = signal.trim().toUpperCase();
    const allowed = new Set(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGUSR1", "SIGUSR2", "SIGSTOP", "SIGCONT"]);
    if (!allowed.has(sig)) {
      return { ok: false, error: `invalid_signal:${signal}` };
    }
    try {
      process.kill(pid, sig as NodeJS.Signals);
      return { ok: true };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ESRCH") {
        return { ok: false, error: "process_not_found" };
      }
      return { ok: false, error: code ?? String(err) };
    }
  }

  async getSystemInfo(): Promise<SystemInfo> {
    const env = this.getEnv();
    const cpus = os.cpus();
    let totalMemBytes = os.totalmem();
    let freeMemBytes = os.freemem();
    try {
      const meminfo = await fs.readFile(join(this.procRoot, "meminfo"), "utf8");
      const mTotal = /^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo);
      const mAvail = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
      if (mTotal) totalMemBytes = Number(mTotal[1]) * 1024;
      if (mAvail) freeMemBytes = Number(mAvail[1]) * 1024;
    } catch {
      /* fallback to os.* */
    }

    let gpus: GpuInfo[] | undefined;
    try {
      const res = await this.execCommandFn(
        "nvidia-smi",
        ["--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
        { timeoutMs: 2500, env: buildScrubbedEnv(this.opts.env) },
      );
      if (res.exitCode === 0) {
        const text = typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8");
        const parsed: GpuInfo[] = [];
        for (const line of text.split(/\r?\n/)) {
          const cols = line.split(",").map((s) => s.trim());
          if (cols.length >= 6) {
            parsed.push({
              index: Number(cols[0]),
              name: cols[1]!,
              memoryUsedMiB: Number(cols[2]),
              memoryTotalMiB: Number(cols[3]),
              utilizationPct: Number(cols[4]),
              temperatureC: Number(cols[5]),
            });
          }
        }
        if (parsed.length > 0) gpus = parsed;
      }
    } catch {
      /* nvidia-smi not available */
    }

    const load = os.loadavg();
    return {
      hostname: os.hostname(),
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      uptimeSec: Math.floor(os.uptime()),
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model ?? "unknown",
      loadAvg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
      totalMemBytes,
      freeMemBytes,
      display: env.DISPLAY ?? null,
      waylandDisplay: env.WAYLAND_DISPLAY ?? null,
      ...(gpus ? { gpus } : {}),
    };
  }

  async getEnvInfo(filter?: string): Promise<EnvInfo> {
    const env = this.getEnv();
    const scrubbed = buildScrubbedEnv(env);
    const variables: Record<string, string> = {};
    const f = filter?.toLowerCase();
    for (const [k, v] of Object.entries(scrubbed)) {
      if (v === undefined) continue;
      if (f && !k.toLowerCase().includes(f)) continue;
      variables[k] = redactSecrets(v).text;
    }

    return {
      platform: process.platform,
      shell: env.SHELL || "/bin/sh",
      cwd: process.cwd(),
      homeDir: os.homedir(),
      tempDir: os.tmpdir(),
      nodeVersion: process.version,
      display: env.DISPLAY ?? null,
      waylandDisplay: env.WAYLAND_DISPLAY ?? null,
      sessionType: env.XDG_SESSION_TYPE ?? (env.WAYLAND_DISPLAY ? "wayland" : env.DISPLAY ? "x11" : null),
      desktop: env.XDG_CURRENT_DESKTOP ?? env.DESKTOP_SESSION ?? null,
      variables,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const w = this.worker;
    if (!w || w.exitCode !== null) {
      this.worker = null;
      return;
    }
    try {
      if (w.stdin) {
        w.stdin.write(`${JSON.stringify({ id: this.nextReqId++, op: "shutdown", params: {} })}\n`);
        w.stdin.end();
      }
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      const t1 = setTimeout(() => {
        try {
          w.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, 250);
      const t2 = setTimeout(() => {
        try {
          w.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        finish();
      }, 750);
      w.once("exit", () => {
        clearTimeout(t1);
        clearTimeout(t2);
        finish();
      });
    });
    this.worker = null;
  }
}

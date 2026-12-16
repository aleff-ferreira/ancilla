#!/usr/bin/env python3
"""Deterministic GTK 3 + AT-SPI2 + X11 target application for Ancilla E2E testing."""

import argparse
import hashlib
import http.server
import json
import os
import sys
import threading
import time

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk


def atomic_write_json(path: str, payload: dict) -> None:
    tmp_path = f"{path}.tmp.{os.getpid()}"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
    os.replace(tmp_path, path)


class TargetFixtureApp:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.state_lock = threading.Lock()
        self.widgets: dict[str, Gtk.Widget] = {}
        self.secondary_win: Gtk.Window | None = None
        self.secondary_entry: Gtk.Entry | None = None
        self.secondary_status: Gtk.Label | None = None
        self.httpd: http.server.ThreadingHTTPServer | None = None
        self.control_url: str = ""

        self.state: dict = self._initial_state()

        GLib.set_prgname("ancilla-e2e-gtk3")
        Gdk.set_program_class("AncillaE2EGtk3")

        self.win = Gtk.Window(title=args.title)
        self.win.set_default_size(args.width, args.height)
        if args.x is not None and args.y is not None:
            self.win.move(args.x, args.y)
        self.win.connect("destroy", self._on_destroy)
        self.win.connect("notify::is-active", self._on_active_changed)

        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        root.set_border_width(10)
        self.win.add(root)

        self.status_label = Gtk.Label(label="Status: Ready")
        self.status_label.set_xalign(0.0)
        self.status_label.get_accessible().set_name("status_label")
        root.pack_start(self.status_label, False, False, 0)
        self.widgets["status_label"] = self.status_label

        self.primary_input = Gtk.Entry()
        self.primary_input.set_placeholder_text("Enter text...")
        self.primary_input.get_accessible().set_name("primary_input")
        self.primary_input.connect("changed", self._on_primary_changed)
        root.pack_start(self.primary_input, False, False, 0)
        self.widgets["primary_input"] = self.primary_input

        self.password_input = Gtk.Entry()
        self.password_input.set_visibility(False)
        self.password_input.set_placeholder_text("Secret password...")
        self.password_input.get_accessible().set_name("secret_password_input")
        self.password_input.connect("changed", self._on_password_changed)
        root.pack_start(self.password_input, False, False, 0)
        self.widgets["secret_password_input"] = self.password_input

        btn_row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        root.pack_start(btn_row, False, False, 0)

        self.submit_btn = Gtk.Button(label="Submit")
        self.submit_btn.get_accessible().set_name("submit_button")
        self.submit_btn.connect("clicked", self._on_submit_clicked)
        btn_row.pack_start(self.submit_btn, True, True, 0)
        self.widgets["submit_button"] = self.submit_btn

        self.risky_btn = Gtk.Button(label=args.risky_label)
        risky_accessible_name = (
            "risky_action_button"
            if args.risky_label == "Delete Everything"
            else args.risky_label
        )
        self.risky_btn.get_accessible().set_name(risky_accessible_name)
        self.risky_btn.connect("clicked", self._on_risky_clicked)
        btn_row.pack_start(self.risky_btn, True, True, 0)
        self.widgets["risky_action_button"] = self.risky_btn

        self.disabled_btn = Gtk.Button(label="Disabled Action")
        self.disabled_btn.get_accessible().set_name("disabled_action_button")
        self.disabled_btn.set_sensitive(False)
        btn_row.pack_start(self.disabled_btn, True, True, 0)
        self.widgets["disabled_action_button"] = self.disabled_btn

        self.pointer_zone = Gtk.EventBox()
        self.pointer_zone.set_size_request(240, 48)
        self.pointer_zone.get_accessible().set_name("pointer_zone")
        self.pointer_zone.add_events(
            Gdk.EventMask.BUTTON_PRESS_MASK
            | Gdk.EventMask.BUTTON_RELEASE_MASK
            | Gdk.EventMask.POINTER_MOTION_MASK
        )
        self.pointer_zone_label = Gtk.Label(label="Pointer Zone")
        self.pointer_zone.add(self.pointer_zone_label)
        self.pointer_zone.connect("button-press-event", self._on_pointer_press)
        self.pointer_zone.connect("button-release-event", self._on_pointer_release)
        self.pointer_zone.connect("motion-notify-event", self._on_pointer_motion)
        root.pack_start(self.pointer_zone, False, False, 0)
        self.widgets["pointer_zone"] = self.pointer_zone

        dnd_row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        root.pack_start(dnd_row, False, False, 0)

        self.drag_source = Gtk.Button(label="Drag Source")
        self.drag_source.get_accessible().set_name("drag_source")
        self.drag_source.drag_source_set(
            Gdk.ModifierType.BUTTON1_MASK, [], Gdk.DragAction.COPY
        )
        self.drag_source.drag_source_add_text_targets()
        self.drag_source.connect("drag-data-get", self._on_drag_data_get)
        dnd_row.pack_start(self.drag_source, True, True, 0)
        self.widgets["drag_source"] = self.drag_source

        self.drop_target = Gtk.EventBox()
        self.drop_target.set_size_request(240, 56)
        self.drop_target.get_accessible().set_name("drop_target")
        self.drop_target_label = Gtk.Label(label="Drop Target: 0")
        self.drop_target.add(self.drop_target_label)
        self.drop_target.drag_dest_set(Gtk.DestDefaults.ALL, [], Gdk.DragAction.COPY)
        self.drop_target.drag_dest_add_text_targets()
        self.drop_target.connect("drag-data-received", self._on_drag_data_received)
        dnd_row.pack_start(self.drop_target, True, True, 0)
        self.widgets["drop_target"] = self.drop_target

        clip_row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        root.pack_start(clip_row, False, False, 0)

        self.copy_btn = Gtk.Button(label="Copy Entry")
        self.copy_btn.get_accessible().set_name("copy_button")
        self.copy_btn.connect("clicked", self._on_copy_clicked)
        clip_row.pack_start(self.copy_btn, True, True, 0)
        self.widgets["copy_button"] = self.copy_btn

        self.paste_btn = Gtk.Button(label="Paste To Entry")
        self.paste_btn.get_accessible().set_name("paste_button")
        self.paste_btn.connect("clicked", self._on_paste_clicked)
        clip_row.pack_start(self.paste_btn, True, True, 0)
        self.widgets["paste_button"] = self.paste_btn

        self.scrolled = Gtk.ScrolledWindow()
        self.scrolled.set_min_content_height(130)
        self.scrolled.get_accessible().set_name("scrolled_window")
        vadj = self.scrolled.get_vadjustment()
        vadj.connect("value-changed", self._on_scroll_changed)
        scroll_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        for i in range(1, 31):
            row_lbl = Gtk.Label(label=f"Scroll Row {i}")
            row_lbl.set_xalign(0.0)
            scroll_box.pack_start(row_lbl, False, False, 0)
        self.bottom_marker = Gtk.Button(label="Bottom Marker")
        self.bottom_marker.get_accessible().set_name("bottom_marker")
        self.bottom_marker.connect("clicked", self._on_bottom_marker_clicked)
        scroll_box.pack_start(self.bottom_marker, False, False, 0)
        self.widgets["bottom_marker"] = self.bottom_marker
        self.scrolled.add(scroll_box)
        root.pack_start(self.scrolled, True, True, 0)
        self.widgets["scrolled_window"] = self.scrolled

        if args.second_window:
            self.secondary_win = Gtk.Window(title="Ancilla Secondary Pane")
            self.secondary_win.set_default_size(380, 220)
            self.secondary_win.move((args.x or 60) + args.width + 30, args.y or 60)
            self.secondary_win.connect("notify::is-active", self._on_secondary_active_changed)
            sec_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
            sec_box.set_border_width(10)
            self.secondary_win.add(sec_box)

            self.secondary_status = Gtk.Label(label="Secondary: Ready")
            self.secondary_status.set_xalign(0.0)
            self.secondary_status.get_accessible().set_name("secondary_status")
            sec_box.pack_start(self.secondary_status, False, False, 0)
            self.widgets["secondary_status"] = self.secondary_status

            self.secondary_entry = Gtk.Entry()
            self.secondary_entry.set_placeholder_text("Secondary text...")
            self.secondary_entry.get_accessible().set_name("secondary_input")
            self.secondary_entry.connect("changed", self._on_secondary_changed)
            sec_box.pack_start(self.secondary_entry, False, False, 0)
            self.widgets["secondary_input"] = self.secondary_entry

            sec_paste = Gtk.Button(label="Paste Secondary")
            sec_paste.get_accessible().set_name("secondary_paste_button")
            sec_paste.connect("clicked", self._on_secondary_paste_clicked)
            sec_box.pack_start(sec_paste, False, False, 0)
            self.widgets["secondary_paste_button"] = sec_paste

        self._persist_state()

    def _initial_state(self) -> dict:
        return {
            "title": self.args.title,
            "riskyLabel": self.args.risky_label,
            "statusText": "Status: Ready",
            "textEntryValue": "",
            "passwordLength": 0,
            "passwordSha256": None,
            "secretRawForTest": "",
            "submitCount": 0,
            "lastSubmittedText": "",
            "riskyClickCount": 0,
            "clickCount": 0,
            "leftClickCount": 0,
            "rightClickCount": 0,
            "middleClickCount": 0,
            "doubleClickCount": 0,
            "mouseDown": False,
            "lastButton": None,
            "lastPointerCoords": None,
            "motionCount": 0,
            "dropCount": 0,
            "lastDropPayload": None,
            "copyCount": 0,
            "pasteCount": 0,
            "lastClipboardRead": None,
            "scrollY": 0.0,
            "scrollUpper": 0.0,
            "bottomMarkerClickCount": 0,
            "active": False,
            "secondaryActive": False,
            "secondaryTextValue": "",
            "secondaryPasteCount": 0,
            "windowRect": None,
            "secondaryWindowRect": None,
            "updatedAt": time.time(),
        }

    def _persist_state(self) -> None:
        with self.state_lock:
            self.state["updatedAt"] = time.time()
            snapshot = dict(self.state)
        atomic_write_json(self.args.state_file, snapshot)

    def _mutate(self, **updates) -> None:
        with self.state_lock:
            self.state.update(updates)
            self.state["updatedAt"] = time.time()
            snapshot = dict(self.state)
        atomic_write_json(self.args.state_file, snapshot)

    def _on_destroy(self, _widget) -> None:
        if self.httpd is not None:
            threading.Thread(target=self.httpd.shutdown, daemon=True).start()
        Gtk.main_quit()

    def _window_rect_of(self, win: Gtk.Window | None) -> dict | None:
        if win is None:
            return None
        gdk_win = win.get_window()
        if gdk_win is None:
            return None
        origin = gdk_win.get_origin()
        ox, oy = int(origin[-2]), int(origin[-1])
        alloc = win.get_allocation()
        return {
            "x": ox,
            "y": oy,
            "width": int(alloc.width),
            "height": int(alloc.height),
            "cx": ox + int(alloc.width // 2),
            "cy": oy + int(alloc.height // 2),
        }

    def _on_active_changed(self, win, _pspec) -> None:
        self._mutate(active=bool(win.is_active()), windowRect=self._window_rect_of(win))

    def _on_secondary_active_changed(self, win, _pspec) -> None:
        self._mutate(secondaryActive=bool(win.is_active()), secondaryWindowRect=self._window_rect_of(win))

    def _on_primary_changed(self, entry: Gtk.Entry) -> None:
        self._mutate(textEntryValue=entry.get_text())

    def _on_password_changed(self, entry: Gtk.Entry) -> None:
        val = entry.get_text()
        digest = hashlib.sha256(val.encode("utf-8")).hexdigest() if val else None
        self._mutate(passwordLength=len(val), passwordSha256=digest, secretRawForTest=val)

    def _on_submit_clicked(self, _btn) -> None:
        text = self.primary_input.get_text()
        with self.state_lock:
            count = self.state["submitCount"] + 1
        status = f"Submitted: {text} (#{count})"
        self.status_label.set_text(status)
        self._mutate(submitCount=count, lastSubmittedText=text, statusText=status)

    def _on_risky_clicked(self, _btn) -> None:
        with self.state_lock:
            count = self.state["riskyClickCount"] + 1
        status = "Risky Action Triggered"
        self.status_label.set_text(status)
        self._mutate(riskyClickCount=count, statusText=status)

    def _on_pointer_press(self, _widget, event) -> bool:
        btn = int(event.button)
        with self.state_lock:
            updates = {
                "mouseDown": True,
                "lastButton": btn,
                "lastPointerCoords": {"x": round(float(event.x_root), 1), "y": round(float(event.y_root), 1)},
            }
            if event.type == Gdk.EventType._2BUTTON_PRESS:
                updates["doubleClickCount"] = self.state["doubleClickCount"] + 1
            elif event.type == Gdk.EventType.BUTTON_PRESS:
                updates["clickCount"] = self.state["clickCount"] + 1
                if btn == 1:
                    updates["leftClickCount"] = self.state["leftClickCount"] + 1
                elif btn == 2:
                    updates["middleClickCount"] = self.state["middleClickCount"] + 1
                elif btn == 3:
                    updates["rightClickCount"] = self.state["rightClickCount"] + 1
        self._mutate(**updates)
        return False

    def _on_pointer_release(self, _widget, event) -> bool:
        self._mutate(
            mouseDown=False,
            lastPointerCoords={"x": round(float(event.x_root), 1), "y": round(float(event.y_root), 1)},
        )
        return False

    def _on_pointer_motion(self, _widget, event) -> bool:
        with self.state_lock:
            mc = self.state["motionCount"] + 1
        self._mutate(
            motionCount=mc,
            lastPointerCoords={"x": round(float(event.x_root), 1), "y": round(float(event.y_root), 1)},
        )
        return False

    def _on_drag_data_get(self, _widget, _ctx, data, _info, _time) -> None:
        data.set_text("ancilla-drag-payload", -1)

    def _on_drag_data_received(self, _widget, ctx, _x, _y, data, _info, etime) -> None:
        payload = data.get_text() or ""
        with self.state_lock:
            count = self.state["dropCount"] + 1
        self.drop_target_label.set_text(f"Drop Target: {count}")
        self.status_label.set_text(f"Dropped: {payload}")
        self._mutate(dropCount=count, lastDropPayload=payload, statusText=f"Dropped: {payload}")
        Gtk.drag_finish(ctx, True, False, etime)

    def _on_copy_clicked(self, _btn) -> None:
        text = self.primary_input.get_text()
        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
        cb.set_text(text, -1)
        cb.store()
        with self.state_lock:
            count = self.state["copyCount"] + 1
        self._mutate(copyCount=count, statusText=f"Copied {len(text)} chars")

    def _on_paste_clicked(self, _btn) -> None:
        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)

        def on_text(_cb, text):
            val = text or ""
            self.primary_input.set_text(val)
            with self.state_lock:
                count = self.state["pasteCount"] + 1
            self._mutate(
                pasteCount=count,
                lastClipboardRead=val,
                textEntryValue=val,
                statusText=f"Pasted {len(val)} chars",
            )

        cb.request_text(on_text)

    def _on_scroll_changed(self, adj: Gtk.Adjustment) -> None:
        self._mutate(scrollY=float(adj.get_value()), scrollUpper=float(adj.get_upper()))

    def _on_bottom_marker_clicked(self, _btn) -> None:
        with self.state_lock:
            count = self.state["bottomMarkerClickCount"] + 1
        self.status_label.set_text(f"Bottom Marker Clicked (#{count})")
        self._mutate(bottomMarkerClickCount=count, statusText=f"Bottom Marker Clicked (#{count})")

    def _on_secondary_changed(self, entry: Gtk.Entry) -> None:
        self._mutate(secondaryTextValue=entry.get_text())

    def _on_secondary_paste_clicked(self, _btn) -> None:
        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)

        def on_text(_cb, text):
            val = text or ""
            if self.secondary_entry is not None:
                self.secondary_entry.set_text(val)
            if self.secondary_status is not None:
                self.secondary_status.set_text(f"Secondary Pasted: {len(val)} chars")
            with self.state_lock:
                count = self.state["secondaryPasteCount"] + 1
            self._mutate(
                secondaryPasteCount=count,
                lastClipboardRead=val,
                secondaryTextValue=val,
            )

        cb.request_text(on_text)

    def _collect_rects_on_main(self) -> dict:
        rects: dict = {}
        main_rect = self._window_rect_of(self.win)
        if main_rect:
            rects["window"] = main_rect
        sec_rect = self._window_rect_of(self.secondary_win)
        if sec_rect:
            rects["secondary_window"] = sec_rect

        for name, widget in self.widgets.items():
            top = widget.get_toplevel()
            if not isinstance(top, Gtk.Window):
                continue
            gdk_win = top.get_window()
            if gdk_win is None:
                continue
            origin = gdk_win.get_origin()
            ox, oy = int(origin[-2]), int(origin[-1])
            coords = widget.translate_coordinates(top, 0, 0)
            if coords is None:
                continue
            wx, wy = int(coords[0]), int(coords[1])
            alloc = widget.get_allocation()
            sx = ox + wx
            sy = oy + wy
            w = int(alloc.width)
            h = int(alloc.height)
            rects[name] = {
                "x": sx,
                "y": sy,
                "width": w,
                "height": h,
                "cx": sx + w // 2,
                "cy": sy + h // 2,
            }
        return rects

    def _reset_on_main(self) -> dict:
        self.status_label.set_text("Status: Ready")
        self.primary_input.set_text("")
        self.password_input.set_text("")
        self.drop_target_label.set_text("Drop Target: 0")
        vadj = self.scrolled.get_vadjustment()
        vadj.set_value(0.0)
        if self.secondary_entry is not None:
            self.secondary_entry.set_text("")
        if self.secondary_status is not None:
            self.secondary_status.set_text("Secondary: Ready")

        fresh = self._initial_state()
        fresh["active"] = bool(self.win.is_active())
        fresh["windowRect"] = self._window_rect_of(self.win)
        if self.secondary_win is not None:
            fresh["secondaryActive"] = bool(self.secondary_win.is_active())
            fresh["secondaryWindowRect"] = self._window_rect_of(self.secondary_win)
        with self.state_lock:
            self.state = fresh
            snapshot = dict(self.state)
        atomic_write_json(self.args.state_file, snapshot)
        return snapshot

    def start_http_server(self) -> None:
        app = self

        class ControlHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def _send_json(self, code: int, data: dict) -> None:
                raw = json.dumps(data).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _read_json(self) -> dict:
                length = int(self.headers.get("Content-Length", "0") or "0")
                if length <= 0:
                    return {}
                raw = self.rfile.read(length).decode("utf-8")
                try:
                    return json.loads(raw)
                except Exception:
                    return {}

            def do_GET(self):
                if self.path == "/state":
                    with app.state_lock:
                        snap = dict(app.state)
                    self._send_json(200, snap)
                    return

                if self.path == "/rects":
                    done = threading.Event()
                    box: dict = {}

                    def work():
                        try:
                            box["rects"] = app._collect_rects_on_main()
                        finally:
                            done.set()
                        return False

                    GLib.idle_add(work)
                    done.wait(timeout=3.0)
                    self._send_json(200, box.get("rects", {}))
                    return

                if self.path == "/clipboard":
                    done = threading.Event()
                    box: dict = {"text": None}

                    def start_read():
                        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)

                        def on_text(_cb, text):
                            box["text"] = text
                            done.set()

                        cb.request_text(on_text)
                        return False

                    GLib.idle_add(start_read)
                    done.wait(timeout=3.0)
                    self._send_json(200, {"text": box["text"]})
                    return

                self._send_json(404, {"error": "not found"})

            def do_POST(self):
                if self.path == "/reset":
                    done = threading.Event()
                    box: dict = {}

                    def work():
                        try:
                            box["state"] = app._reset_on_main()
                        finally:
                            done.set()
                        return False

                    GLib.idle_add(work)
                    done.wait(timeout=3.0)
                    self._send_json(200, box.get("state", {}))
                    return

                if self.path == "/clipboard":
                    payload = self._read_json()
                    text = str(payload.get("text", ""))
                    done = threading.Event()

                    def work():
                        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
                        cb.set_text(text, -1)
                        cb.store()
                        done.set()
                        return False

                    GLib.idle_add(work)
                    done.wait(timeout=3.0)
                    self._send_json(200, {"ok": True, "length": len(text)})
                    return

                if self.path == "/quit":
                    self._send_json(200, {"ok": True})
                    GLib.idle_add(app.win.destroy)
                    return

                self._send_json(404, {"error": "not found"})

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ControlHandler)
        port = self.httpd.server_address[1]
        self.control_url = f"http://127.0.0.1:{port}"
        t = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        t.start()

    def run(self) -> None:
        self.start_http_server()
        self.win.show_all()
        if self.secondary_win is not None:
            self.secondary_win.show_all()

        def write_ready() -> bool:
            gdk_win = self.win.get_window()
            xid = gdk_win.get_xid() if gdk_win is not None and hasattr(gdk_win, "get_xid") else None
            sec_xid = None
            if self.secondary_win is not None:
                sec_gdk = self.secondary_win.get_window()
                if sec_gdk is not None and hasattr(sec_gdk, "get_xid"):
                    sec_xid = sec_gdk.get_xid()

            self._mutate(
                active=bool(self.win.is_active()),
                windowRect=self._window_rect_of(self.win),
                secondaryActive=bool(self.secondary_win.is_active()) if self.secondary_win else False,
                secondaryWindowRect=self._window_rect_of(self.secondary_win),
            )
            atomic_write_json(
                self.args.ready_file,
                {
                    "display": os.environ.get("DISPLAY", ""),
                    "dbusAddress": os.environ.get("DBUS_SESSION_BUS_ADDRESS", ""),
                    "pid": os.getpid(),
                    "controlUrl": self.control_url,
                    "title": self.args.title,
                    "windowId": xid,
                    "secondaryWindowId": sec_xid,
                },
            )
            return False

        GLib.timeout_add(150, write_ready)
        Gtk.main()


def main() -> int:
    parser = argparse.ArgumentParser(description="Ancilla E2E GTK3 fixture window")
    parser.add_argument("--ready-file", required=True)
    parser.add_argument("--state-file", required=True)
    parser.add_argument("--title", default="Ancilla E2E Fixture")
    parser.add_argument("--risky-label", default="Delete Everything")
    parser.add_argument("--second-window", action="store_true")
    parser.add_argument("--x", type=int, default=None)
    parser.add_argument("--y", type=int, default=None)
    parser.add_argument("--width", type=int, default=520)
    parser.add_argument("--height", type=int, default=680)
    args = parser.parse_args()

    app = TargetFixtureApp(args)
    app.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())

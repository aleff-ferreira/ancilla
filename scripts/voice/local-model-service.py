#!/usr/bin/env python3
"""Serve configured local chat models through their individual inference engines."""

import argparse
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
import re
import select
import socket
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class InsufficientMemory(RuntimeError):
    pass


@dataclass(eq=False)
class QueuedRequest:
    model: str
    bypassed: bool = False


class WorkerQueue:
    """One GPU slot, with at most one resident job ahead of the oldest waiter."""

    def __init__(self):
        self.changed = threading.Condition()
        self.waiting = []
        self.current = None
        self.phase = "idle"

    def next(self, resident):
        oldest = self.waiting[0]
        if not oldest.bypassed:
            return next((job for job in self.waiting if job.model == resident), oldest)
        return oldest

    @contextlib.contextmanager
    def reserve(self, model, resident, cancelled):
        job = QueuedRequest(model)
        with self.changed:
            self.waiting.append(job)
            try:
                while True:
                    if cancelled():
                        raise ConnectionAbortedError("The waiting request was cancelled.")
                    if self.current is None and self.next(resident()) is job:
                        if self.waiting[0] is not job:
                            self.waiting[0].bypassed = True
                        self.current = job
                        self.phase = "loading"
                        break
                    self.changed.wait(0.2)
            finally:
                self.waiting.remove(job)
                self.changed.notify_all()
        try:
            yield
        finally:
            with self.changed:
                self.current = None
                self.phase = "idle"
                self.changed.notify_all()

    def status(self, model, resident):
        with self.changed:
            queued = sum(job.model == model for job in self.waiting)
            phase = self.phase if self.current and self.current.model == model else "queued" if queued else "resident" if resident == model else "unloaded"
            return {"loaded": resident == model, "phase": phase, "queued": queued, "queueDepth": len(self.waiting)}


def peer_closed(connection):
    if not select.select([connection], [], [], 0)[0]:
        return False
    try:
        return not connection.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
    except BlockingIOError:
        return False
    except ConnectionError:
        return True


def placement_margin(profile, placement):
    args = placement["args"]
    for flag in ("-ngl", "--gpu-layers"):
        if flag in args and args[args.index(flag) + 1] == "0":
            return 0
    return max(0, profile.get("headroomMiB", 0))


class Engine:
    def __init__(self, profiles, log_dir, idle_seconds):
        self.profiles = profiles
        self.log_dir = log_dir
        self.log_dir.mkdir(parents=True, exist_ok=True)
        self.idle_seconds = idle_seconds
        self.lock = threading.Lock()
        self.queue = WorkerQueue()
        self.active = None
        self.child = None
        self.last_use = 0
        self.closed = threading.Event()
        threading.Thread(target=self.reap_idle, daemon=True).start()

    def reap_idle(self):
        while not self.closed.wait(5):
            if self.lock.acquire(blocking=False):
                try:
                    if self.child and time.monotonic() - self.last_use > self.idle_seconds:
                        self.unload()
                    elif self.active and time.monotonic() - self.last_use > 3:
                        with contextlib.suppress(OSError, ValueError, subprocess.SubprocessError):
                            if self.free_vram() < max(1024, self.profiles[self.active].get("reserveMiB", 1024)):
                                self.unload()
                finally:
                    self.lock.release()

    def unload(self):
        if self.child and self.child.poll() is None:
            self.child.terminate()
            try:
                self.child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait()
        self.active = self.child = None

    def free_vram(self):
        result = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                                capture_output=True, text=True, timeout=4, check=True)
        return int(result.stdout.splitlines()[0])

    def start(self, model):
        profile = self.profiles[model]
        reserve = max(1024, profile.get("reserveMiB", 1024))
        if self.active == model and self.child and self.child.poll() is None and self.free_vram() >= reserve:
            return
        if not Path(profile["weights"]).is_file():
            raise RuntimeError(f"The weights for {model} are still unavailable.")
        binary = Path(profile["binary"])
        if not binary.is_file() or not os.access(binary, os.X_OK):
            raise RuntimeError(f"The engine binary for {model} is missing or not executable.")
        self.unload()
        with (self.log_dir / "gpu-placement.lock").open("a") as lease:
            fcntl.flock(lease.fileno(), fcntl.LOCK_EX)
            free = 0
            for placement in profile["placements"]:
                free = self.free_vram()
                margin = placement_margin(profile, placement)
                if placement["minFreeMiB"] + margin > free:
                    continue
                try:
                    self.start_placement(model, profile, placement)
                    return
                except InsufficientMemory:
                    continue
            raise RuntimeError(f"Waiting for GPU memory. Available before loading: {free} MiB.")

    def start_placement(self, model, profile, placement):
        port = profile["enginePort"]
        binary = Path(profile["binary"])
        args = [str(binary), "--model", profile["weights"], "--alias", model, "--host", "127.0.0.1",
                "--port", str(port), "--ctx-size", str(profile["context"]), "--parallel", "1",
                "--jinja", *profile["args"], *placement["args"]]
        env = os.environ.copy()
        env["LD_LIBRARY_PATH"] = ":".join([str(binary.parent), *profile.get("libraries", []), "/usr/lib/wsl/lib"])
        logfile = self.log_dir / (model + ".log")
        with logfile.open("ab") as log:
            log.write(("\n" + json.dumps({"launch": args, "time": time.time()}) + "\n").encode())
            log.flush()
            start_offset = log.tell()
            self.child = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        stop = time.monotonic() + 150
        check_memory_at = time.monotonic()
        reserve = max(1024, profile.get("reserveMiB", 1024))
        try:
            while time.monotonic() < stop:
                if self.child.poll() is not None:
                    with logfile.open("rb") as log:
                        log.seek(max(start_offset, logfile.stat().st_size - 65536))
                        tail = log.read().decode(errors="replace")
                    if re.search(r"CUDA(?: error[: ]+|\s+)out of memory|cudaMalloc[^\n]*(?:failed|out of memory)|failed to allocate[^\n]*(?:CUDA|GPU)[^\n]*buffer", tail, re.I):
                        raise InsufficientMemory(f"{model} exceeded available GPU memory.")
                    raise RuntimeError(f"{model} failed to load (exit {self.child.returncode}). See its local engine log.")
                if time.monotonic() >= check_memory_at:
                    if self.free_vram() < reserve:
                        raise InsufficientMemory(f"Loading {model} reached the foreground GPU reserve.")
                    check_memory_at = time.monotonic() + 0.5
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
                try:
                    conn.request("GET", "/v1/models")
                    reply = conn.getresponse()
                    if reply.status == 200 and any(row.get("id") == model for row in json.load(reply).get("data", [])):
                        if self.free_vram() < reserve + placement_margin(profile, placement):
                            raise InsufficientMemory(f"{model} would consume the foreground GPU reserve.")
                        self.active = model
                        return
                except (OSError, http.client.HTTPException):
                    pass
                finally:
                    conn.close()
                time.sleep(0.25)
            raise RuntimeError(f"Timed out loading {model}.")
        except BaseException:
            self.unload()
            raise

    @contextlib.contextmanager
    def acquire(self, model, cancelled=lambda: False):
        entered = time.monotonic()
        with self.queue.reserve(model, lambda: self.active, lambda: self.closed.is_set() or cancelled()), self.lock:
            if cancelled() or self.closed.is_set():
                raise ConnectionAbortedError("The request ended before placement.")
            selected = time.monotonic()
            try:
                self.start(model)
                loaded = time.monotonic()
                with self.queue.changed:
                    self.queue.phase = "generating"
                yield self.profiles[model], (selected - entered) * 1000, (loaded - selected) * 1000
            finally:
                self.last_use = time.monotonic()


def engine_json(port, path, payload):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request("POST", path, json.dumps(payload).encode(), {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError(f"The model could not render the request ({path}, HTTP {response.status}).")
        return json.load(response)
    finally:
        conn.close()


def fit_request(profile, body):
    messages = list(body.get("messages", []))
    if not messages:
        raise ValueError("A chat request needs messages.")
    cap = min(int(body.get("max_tokens") or body.get("max_completion_tokens") or profile["maxOutput"]), profile["maxOutput"])
    if cap < 1:
        raise ValueError("Output budget must be positive.")
    kwargs = dict(profile.get("template", {}))
    kwargs.update(body.get("chat_template_kwargs", {}))
    body.update(max_tokens=cap, chat_template_kwargs=kwargs)
    body.pop("max_completion_tokens", None)
    while True:
        payload = {"messages": messages, "add_generation_prompt": True, "chat_template_kwargs": kwargs}
        if body.get("tools"):
            payload["tools"] = body["tools"]
        rendered = engine_json(profile["enginePort"], "/apply-template", payload)["prompt"]
        count = len(engine_json(profile["enginePort"], "/tokenize", {"content": rendered, "add_special": True, "parse_special": True})["tokens"])
        if count + cap + 16 <= profile["context"]:
            body["messages"] = messages
            return
        turns = [i for i, message in enumerate(messages) if message.get("role") == "user"]
        if len(turns) < 2:
            remaining = profile["context"] - count - 16
            if remaining >= min(cap, 64):
                body.update(max_tokens=remaining, messages=messages)
                return
            raise ValueError("This request and its tools exceed the loaded model context.")
        del messages[turns[0]:turns[1]]


class ResponseReceipt:
    def __init__(self, target, streaming):
        self.path = Path(target)
        self.streaming = streaming
        self.buffer = b""
        self.model = None
        self.answer = hashlib.sha256()
        self.nonspace_answer = hashlib.sha256()
        self.complete = False

    def consume(self, obj):
        self.model = obj.get("model") or self.model
        for choice in obj.get("choices", []):
            part = choice.get("delta") or choice.get("message") or {}
            text = part.get("content")
            if isinstance(text, str):
                self.answer.update(text.encode())
                self.nonspace_answer.update("".join(text.split()).encode())

    def feed(self, block):
        self.buffer += block
        if not self.streaming:
            return
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            line = line.strip()
            if line == b"data: [DONE]":
                self.complete = True
            elif line.startswith(b"data:"):
                with contextlib.suppress(ValueError, AttributeError):
                    self.consume(json.loads(line[5:]))

    def finish(self, requested, status):
        if not self.streaming and status == 200:
            with contextlib.suppress(ValueError, AttributeError):
                self.consume(json.loads(self.buffer))
                self.complete = True
        row = {"utc": time.time(), "requested": requested, "returned": self.model, "http": status,
               "complete": self.complete, "answerSha256": self.answer.hexdigest(),
               "nonspaceAnswerSha256": self.nonspace_answer.hexdigest()}
        with self.path.open("a", encoding="utf-8") as out:
            out.write(json.dumps(row) + "\n")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):
        pass

    def send_json(self, status, value):
        encoded = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        model, engine = self.server.model, self.server.engine
        profile = engine.profiles[model]
        ready = Path(profile["weights"]).is_file()
        status = engine.queue.status(model, engine.active)
        if self.path.rstrip("/") == "/v1/models":
            if not ready:
                return self.send_json(503, {"error": {"message": f"Waiting for {model} weights."}})
            self.send_json(200, {"object": "list", "data": [{"id": model, "object": "model", "context_length": profile["context"],
                           "max_output_tokens": profile["maxOutput"], **status}]})
        elif self.path in ("/health", "/v1/health"):
            self.send_json(200 if ready else 503, {"status": "ready" if ready else "missing_weights",
                                "model": model, **status})
        else:
            self.send_json(404, {"error": "Unknown endpoint."})

    def do_POST(self):
        origin = self.headers.get("Origin")
        if origin and origin not in (f"http://localhost:{self.server.server_port}", f"http://127.0.0.1:{self.server.server_port}"):
            return self.send_json(403, {"error": "This model endpoint accepts local requests."})
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            return self.send_json(415, {"error": "A JSON chat request is required."})
        if self.path.rstrip("/") != "/v1/chat/completions":
            return self.send_json(404, {"error": "Unknown endpoint."})
        started = False
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 16 * 1024 * 1024:
                raise ValueError("Invalid request size.")
            body = json.loads(self.rfile.read(length))
            model = self.server.model
            if body.get("model") != model:
                raise ValueError("The requested model does not match this endpoint.")
            with self.server.engine.acquire(model, lambda: peer_closed(self.connection)) as (profile, queue_ms, load_ms):
                fit_request(profile, body)
                conn = http.client.HTTPConnection("127.0.0.1", profile["enginePort"], timeout=240)
                try:
                    conn.request("POST", "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
                    response = conn.getresponse()
                    self.send_response(response.status)
                    self.send_header("Server-Timing", f"queue;dur={queue_ms:.1f}, load;dur={load_ms:.1f}")
                    self.send_header("Content-Type", response.getheader("Content-Type", "application/json"))
                    self.end_headers()
                    started = True
                    audit_path = os.environ.get("ANCILLA_MODEL_RECEIPTS")
                    receipt = ResponseReceipt(audit_path, bool(body.get("stream"))) if audit_path else None
                    while block := response.read1(65536):
                        if receipt:
                            receipt.feed(block)
                        self.wfile.write(block)
                        self.wfile.flush()
                    if receipt:
                        with contextlib.suppress(OSError):
                            receipt.finish(model, response.status)
                finally:
                    conn.close()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except (OSError, RuntimeError, ValueError, http.client.HTTPException, KeyError) as error:
            if not started:
                self.send_json(400 if isinstance(error, ValueError) else 503, {"error": {"message": str(error)}})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    engine = Engine(config["models"], Path(config["logDir"]), config.get("idleSeconds", 120))
    servers = []
    try:
        for model, profile in engine.profiles.items():
            server = ThreadingHTTPServer(("127.0.0.1", profile["port"]), Handler)
            server.model, server.engine = model, engine
            servers.append(server)
            threading.Thread(target=server.serve_forever, daemon=True).start()
        signal.signal(signal.SIGTERM, lambda *_: engine.closed.set())
        engine.closed.wait()
    except KeyboardInterrupt:
        pass
    finally:
        engine.closed.set()
        for server in servers:
            server.shutdown()
            server.server_close()
        with engine.lock:
            engine.unload()


if __name__ == "__main__":
    main()

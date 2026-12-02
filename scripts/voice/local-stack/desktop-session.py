#!/usr/bin/env python3
"""Own the local voice workers until the Windows desktop closes its pipe."""

import fcntl
import json
import os
from pathlib import Path
import select
import shlex
import signal
import subprocess
import sys
import time

DATA = Path.home() / ".local/share/ancilla-voice"
UNITS = Path.home() / ".config/systemd/user"
LEGACY = ("ancilla-voice-models.service", "ancilla-local-talker.service")


def startup_links():
    for name in LEGACY:
        for link in UNITS.glob(f"*.wants/{name}"):
            if link.is_symlink() and link.resolve() == (UNITS / name).resolve():
                yield link


def retire_startup():
    for link in startup_links():
        link.unlink(missing_ok=True)
    runtime = Path("/run/user") / str(os.getuid())
    if (runtime / "bus").is_socket():
        env = {**os.environ, "XDG_RUNTIME_DIR": str(runtime), "DBUS_SESSION_BUS_ADDRESS": f"unix:path={runtime}/bus"}
        subprocess.run(["systemctl", "--user", "daemon-reload"], env=env, check=True)
        known = [name for name in LEGACY if (UNITS / name).is_file()]
        if known:
            subprocess.run(["systemctl", "--user", "stop", *known], env=env, check=True)


def talker_profile():
    path = DATA / "desktop-talker.json"
    if path.is_file():
        return json.loads(path.read_text())
    # Older desktop installations stored their CPU placement and tuning in this unit.
    lines = (UNITS / "ancilla-local-talker.service").read_text().splitlines()
    command = next(line.removeprefix("ExecStart=") for line in lines if line.startswith("ExecStart="))
    environment = {}
    for line in lines:
        if line.startswith("Environment="):
            environment.update(item.split("=", 1) for item in shlex.split(line.removeprefix("Environment=")))
    return {"argv": shlex.split(command), "environment": environment}


def stop_groups(processes):
    for proc in processes:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + 15
    for proc in processes:
        try:
            proc.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            pass
        # The router can have an inference child even if the router itself exited.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()


def run():
    with (DATA / "desktop-session.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if select.select([sys.stdin], [], [], 0)[0]:
            return
        if any(startup_links()):
            retire_startup()
        talker = talker_profile()
        workers = {
            "router": ([sys.executable, DATA / "local-model-service.py", DATA / "profiles.json"],
                       {"PATH": "/usr/lib/wsl/lib:" + os.environ["PATH"]}, 3),
            "talker": (["/usr/bin/nice", "-n", "5", *talker["argv"]], talker["environment"], 8),
        }
        processes = {}
        retry_at = {}
        try:
            while not select.select([sys.stdin], [], [], 0)[0]:
                for name, (args, env, delay) in workers.items():
                    proc = processes.get(name)
                    if proc is not None and proc.poll() is not None:
                        print(f"{name} exited with status {proc.returncode}", file=sys.stderr, flush=True)
                        stop_groups([proc])
                        del processes[name]
                        retry_at[name] = time.monotonic() + delay
                    if name not in processes and time.monotonic() >= retry_at.get(name, 0):
                        processes[name] = subprocess.Popen(args, env={**os.environ, **env},
                                                           stdin=subprocess.DEVNULL, start_new_session=True)
                if select.select([sys.stdin], [], [], 1)[0]:
                    break
        finally:
            stop_groups(list(processes.values()))


if __name__ == "__main__":
    if sys.argv[1:] == ["retire"]:
        retire_startup()
    else:
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        run()

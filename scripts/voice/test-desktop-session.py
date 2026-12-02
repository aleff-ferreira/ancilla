import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


SESSION = Path(__file__).parent / "local-stack/desktop-session.py"


class DesktopSessionTests(unittest.TestCase):
    def test_retirement_removes_only_the_old_voice_unit_links(self):
        spec = importlib.util.spec_from_file_location("desktop_session", SESSION)
        session = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(session)
        with tempfile.TemporaryDirectory() as temp:
            units = Path(temp)
            wants = units / "default.target.wants"
            wants.mkdir()
            for name in (*session.LEGACY, "another.service"):
                (units / name).touch()
                (wants / name).symlink_to(units / name)
            with patch.object(session, "UNITS", units), patch.object(session.subprocess, "run"):
                session.retire_startup()
                session.retire_startup()
            self.assertEqual([f.name for f in wants.iterdir()], ["another.service"])
            self.assertTrue(all((units / name).is_file() for name in session.LEGACY))

    def test_restart_waits_until_the_previous_workers_exit(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp) / ".local/share/ancilla-voice"
            data.mkdir(parents=True)
            worker = """import os, sys, time
from pathlib import Path
with Path(sys.argv[1]).open('a') as f:
    print(os.getpid(), file=f, flush=True)
time.sleep(60)
"""
            (data / "local-model-service.py").write_text(worker)
            (data / "desktop-talker.json").write_text(json.dumps({
                "argv": [sys.executable, str(data / "local-model-service.py"), str(data / "talker-pids")],
                "environment": {},
            }))
            children = []

            def launch():
                proc = subprocess.Popen([sys.executable, SESSION], env={**os.environ, "HOME": temp}, stdin=subprocess.PIPE)
                children.append(proc)
                return proc

            def pids(count):
                end = time.monotonic() + 8
                while time.monotonic() < end:
                    try:
                        rows = [p.read_text().splitlines() for p in [data / "profiles.json", data / "talker-pids"]]
                        if all(len(row) == count for row in rows):
                            return [int(row[-1]) for row in rows]
                    except FileNotFoundError:
                        pass
                    time.sleep(0.05)
                self.fail("The voice workers did not start")

            def close(proc):
                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=8), 0)

            try:
                first = launch()
                old = pids(1)
                second = launch()
                close(first)
                new = pids(2)
                self.assertTrue(set(old).isdisjoint(new))
                for pid in old:
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)
                close(second)
                for pid in new:
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)
            finally:
                for proc in children:
                    if not proc.stdin.closed:
                        proc.stdin.close()
                    proc.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()

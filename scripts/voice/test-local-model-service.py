"""Exercise queue fairness, cancellation and native load errors without allocating GPU memory."""

import importlib.util
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("local_model_service", Path(__file__).with_name("local-model-service.py"))
service = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = service
spec.loader.exec_module(service)


class WorkerTests(unittest.TestCase):
    def test_bounded_preference_and_cancel(self):
        q = service.WorkerQueue()
        order = []
        cancelled = threading.Event()
        threads = []

        def run(label, model):
            try:
                with q.reserve(model, lambda: "resident", lambda: label == "cancelled" and cancelled.is_set()):
                    order.append(label)
            except ConnectionAbortedError:
                pass

        with q.reserve("resident", lambda: None, lambda: False):
            for count, (label, model) in enumerate([("oldest", "other"), ("first", "resident"), ("cancelled", "other"), ("second", "resident")], 1):
                thread = threading.Thread(target=run, args=(label, model))
                threads.append(thread)
                thread.start()
                with q.changed:
                    self.assertTrue(q.changed.wait_for(lambda: len(q.waiting) == count, timeout=2))
            self.assertEqual(q.status("other", "resident")["phase"], "queued")
            cancelled.set()
            with q.changed:
                q.changed.notify_all()
                self.assertTrue(q.changed.wait_for(lambda: len(q.waiting) == 3, timeout=2))
        for thread in threads:
            thread.join(2)
            self.assertFalse(thread.is_alive())
        self.assertEqual(order, ["first", "oldest", "second"])

    def test_native_memory_error_retries_only_lower_placement(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binary = root / "engine"
            binary.write_text("#!/bin/sh\necho 'CUDA error: out of memory' >&2\nexit 1\n")
            binary.chmod(0o700)
            weights = root / "weights"
            weights.touch()
            placements = [{"minFreeMiB": 1000, "args": ["-ngl", str(n)]} for n in (20, 10)]
            profile = {"binary": str(binary), "weights": str(weights), "enginePort": 1, "context": 4096, "args": [], "placements": placements}
            engine = service.Engine({"worker": profile}, root, 60)
            self.addCleanup(engine.closed.set)
            real_launch = engine.start_placement
            attempts = []

            def launch(model, config, placement):
                attempts.append(placement)
                if placement == placements[0]:
                    real_launch(model, config, placement)
                else:
                    engine.active = model

            with patch.object(engine, "free_vram", return_value=8192), patch.object(engine, "start_placement", side_effect=launch):
                engine.start("worker")
                self.assertEqual(attempts, placements)
                attempts.clear()
                binary.write_text("#!/bin/sh\necho 'invalid model format' >&2\nexit 7\n")
                with self.assertRaisesRegex(RuntimeError, "exit 7"):
                    engine.start("worker")
                self.assertEqual(attempts, placements[:1])
                profile["binary"] = str(root / "missing")
                with self.assertRaisesRegex(RuntimeError, "binary"):
                    engine.start("worker")
                weights.unlink()
                with self.assertRaisesRegex(RuntimeError, "weights"):
                    engine.start("worker")


if __name__ == "__main__":
    unittest.main()

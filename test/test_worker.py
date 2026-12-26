from array import array
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import wave

import giga_worker


ROOT = Path(__file__).resolve().parents[1]


class WorkerTests(unittest.TestCase):
    def test_idle_cancel_ping_deadline_duration_limit_and_stdin_eof(self):
        commands = queue.Queue()
        output = queue.Queue()
        captures = queue.Queue()
        seconds = 0

        class Capture:
            closed = False

            def __init__(self):
                captures.put(self)

            def poll(self):
                return array("h") if self.closed else None

            def close(self):
                self.closed = True

        class Model:
            def reset_state(self):
                pass

            def flush(self):
                return ""

        def send(action, session_id):
            commands.put(json.dumps({"cmd": action, "id": session_id}))

        def expect(event, **fields):
            self.assertEqual(output.get(timeout=5), {"event": event, **fields})

        worker = threading.Thread(
            target=giga_worker.serve,
            args=(giga_worker.Inference(Model()), Capture, iter(commands.get, None),
                  lambda event, **fields: output.put({"event": event, **fields})),
            daemon=True,
        )
        with patch.object(giga_worker, "monotonic", lambda: seconds):
            worker.start()
            try:
                expect("ready")
                self.assertTrue(captures.empty())
                send("start", "a")
                expect("started", id="a")
                capture = captures.get_nowait()
                send("cancel", "a")
                expect("cancelled", id="a")
                self.assertTrue(capture.closed)

                send("start", "b")
                expect("started", id="b")
                capture = captures.get_nowait()
                seconds = 11
                send("ping", "b")
                send("check", "b")
                expect("error", id="b", reason="invalid_command")
                seconds = 13
                send("check", "b")
                expect("error", id="b", reason="invalid_command")
                self.assertFalse(capture.closed)
                seconds = 24
                expect("error", id="b", reason="ping_timeout")
                self.assertTrue(capture.closed)

                seconds = 31
                send("start", "c")
                expect("started", id="c")
                capture = captures.get_nowait()
                for seconds in range(41, 331, 10):
                    send("ping", "c")
                    send("check", "c")
                    expect("error", id="c", reason="invalid_command")
                seconds = 330
                send("ping", "c")
                send("check", "c")
                expect("error", id="c", reason="invalid_command")
                self.assertFalse(capture.closed)
                seconds = 331
                expect("final", id="c", text="", limit=True)
                self.assertTrue(capture.closed)

                send("start", "d")
                expect("started", id="d")
                capture = captures.get_nowait()
            finally:
                commands.put(None)
                worker.join(timeout=5)
        self.assertFalse(worker.is_alive())
        self.assertTrue(capture.closed)

    def test_stop_closes_capture_before_inference_and_keeps_buffered_audio(self):
        release = threading.Event()
        decoding = threading.Event()
        closed = threading.Event()
        commands = queue.Queue()
        output = queue.Queue()

        class Capture:
            blocks = iter((array("h", [16384]), array("h", [8192]), array("h")))

            def poll(self):
                return next(self.blocks)

            def close(self):
                closed.set()

        class Model:
            def reset_state(self):
                pass

            def transcribe_partial(self, samples):
                decoding.set()
                if not release.wait(5):
                    raise TimeoutError
                return "one" if samples[0] == 0.5 else " two"

            def flush(self):
                return "!"

        worker = threading.Thread(
            target=giga_worker.serve,
            args=(giga_worker.Inference(Model()), Capture, iter(commands.get, None),
                  lambda event, **fields: output.put({"event": event, **fields})),
            daemon=True,
        )
        worker.start()
        try:
            self.assertEqual(output.get(timeout=5), {"event": "ready"})
            commands.put('{"cmd":"start","id":"a"}')
            self.assertEqual(output.get(timeout=5), {"event": "started", "id": "a"})
            self.assertTrue(decoding.wait(5))
            commands.put('{"cmd":"stop","id":"a"}')
            self.assertTrue(closed.wait(2))
            release.set()
            self.assertEqual(
                output.get(timeout=5),
                {"event": "final", "id": "a", "text": "one two!", "limit": False},
            )
        finally:
            release.set()
            commands.put(None)
            worker.join(timeout=5)

    def test_wav_stream_accumulates_deltas_and_finishes_at_eof(self):
        with tempfile.TemporaryDirectory() as directory:
            wav_path = Path(directory) / "sample.wav"
            with wave.open(str(wav_path), "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                wav.writeframes(b"\x00\x40" * 6400)
            script = """
import os
import giga_worker
import threading

class Model:
    def __init__(self):
        print("Python library output", flush=True)
        os.write(1, b"Native library output\\n")
        self.primed_on = None

    def reset_state(self):
        self.samples = 0

    def transcribe_partial(self, samples):
        if not any(samples):
            assert len(samples) == 1280
            self.primed_on = threading.get_ident()
            return "не вставлять"
        assert self.primed_on == threading.get_ident(), "first microphone packet ran before GPU warm-up"
        assert all(sample == 0.5 for sample in samples)
        self.samples += len(samples)
        return "Привет" if self.samples == 5120 else " мир"

    def flush(self):
        if not self.samples:
            return "прогрев"
        assert self.samples == 6400
        return "!"

giga_worker.load_recognizer = Model
raise SystemExit(giga_worker.main())
"""
            with subprocess.Popen(
                [sys.executable, "-B", "-c", script, "--wav", str(wav_path)],
                cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                encoding="utf-8", env={**os.environ, "PYTHONUTF8": "1"},
            ) as worker:
                output = queue.Queue()

                def read_output():
                    for line in worker.stdout:
                        output.put(json.loads(line))
                    output.put(None)

                reader = threading.Thread(target=read_output, daemon=True)
                reader.start()
                try:
                    self.assertEqual(output.get(timeout=5), {"event": "ready"})
                    for session_id in ("first", "second"):
                        worker.stdin.write(json.dumps({"cmd": "start", "id": session_id}) + "\n")
                        worker.stdin.flush()
                        for expected in [
                            {"event": "started", "id": session_id},
                            {"event": "partial", "id": session_id, "text": "Привет"},
                            {"event": "partial", "id": session_id, "text": "Привет мир"},
                            {"event": "final", "id": session_id, "text": "Привет мир!", "limit": False},
                        ]:
                            self.assertEqual(output.get(timeout=5), expected)
                    worker.stdin.close()
                    self.assertEqual(worker.wait(timeout=5), 0)
                    self.assertIsNone(output.get(timeout=5))
                finally:
                    if worker.poll() is None:
                        worker.kill()
                    reader.join(timeout=5)


if __name__ == "__main__":
    unittest.main()

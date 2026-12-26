"""UTF-8 JSONL worker for the local CUDA GigaAM v4 RNNT model."""

import argparse
from array import array
from concurrent.futures import Future
from dataclasses import dataclass
import json
import os
from pathlib import Path
from queue import Empty, Full, Queue
import sys
from threading import Thread
from time import monotonic
import wave


MODEL_ROOT = Path(r"D:\programms\AstraGigaAM\models")
RATE = 16000
CONTEXT_MS = 320
BLOCK_MS = 80
PACKET = RATE * CONTEXT_MS // 1000
MAX_SECONDS = 300
PING_SECONDS = 12


def load_recognizer():
    import torch

    if not torch.cuda.is_available():
        raise WorkerError("cuda_required")
    checkpoint = MODEL_ROOT / "v4_rnnt.ckpt"
    required = [
        checkpoint,
        MODEL_ROOT / "v4_rnnt_raw_tokenizer.model",
        MODEL_ROOT / "v4_rnnt_e2e_tokenizer.model",
    ]
    if not all(path.is_file() for path in required):
        raise WorkerError("model_files_missing")

    import gigaam

    # The official local checkpoint loader resolves tokenizers beside the weights.
    model = gigaam.load_model(
        str(checkpoint), device="cuda", streaming=True, future_context_ms=CONTEXT_MS
    )

    class Recognizer:
        reset_state = model.reset_state

        def transcribe_partial(self, samples):
            waveform = torch.frombuffer(samples, dtype=torch.float32)
            return model.transcribe_partial(waveform)["e2e"].text

        def flush(self):
            return model.flush()["e2e"].text

    return Recognizer()


class WorkerError(Exception):
    pass


def pcm16(data):
    samples = array("h")
    samples.frombytes(data)
    if sys.byteorder != "little":
        samples.byteswap()
    return samples


class WavSource:
    def __init__(self, path):
        self.file = wave.open(str(path), "rb")
        if (self.file.getnchannels(), self.file.getsampwidth(), self.file.getframerate()) != (1, 2, RATE):
            self.file.close()
            raise WorkerError("wav_requires_mono_pcm16_16000")

    def poll(self):
        if self.file is None:
            return array("h")
        return pcm16(self.file.readframes(PACKET))

    def close(self):
        self.file.close()
        self.file = None


class Microphone:
    def __init__(self):
        import sounddevice as sd

        self.blocks = Queue(maxsize=32)
        self.overrun = False
        self.closed = False
        rate = RATE
        try:
            sd.check_input_settings(channels=1, dtype="int16", samplerate=rate)
        except sd.PortAudioError:
            rate = round(sd.query_devices(kind="input")["default_samplerate"])
        self.rate = rate
        self.remaining = rate
        self.weighted_sum = 0
        self.stream = sd.RawInputStream(
            samplerate=rate, channels=1, dtype="int16",
            blocksize=max(1, round(rate * BLOCK_MS / 1000)), callback=self.callback,
        )
        try:
            self.stream.start()
        except BaseException:
            self.stream.close()
            raise

    def callback(self, data, frames, timing, status):
        if status.input_overflow:
            self.overrun = True
        try:
            self.blocks.put_nowait(bytes(data))
        except Full:
            self.overrun = True

    def poll(self):
        if self.overrun:
            raise WorkerError("microphone_overflow")
        try:
            samples = pcm16(self.blocks.get_nowait())
        except Empty:
            return array("h") if self.closed else None
        if self.rate == RATE:
            return samples
        # Average input over each output sample interval. Integer phase and the
        # unfinished interval carry across callbacks, with no rounding drift.
        output = array("h")
        for sample in samples:
            available = RATE
            while available >= self.remaining:
                available -= self.remaining
                self.weighted_sum += sample * self.remaining
                output.append(round(self.weighted_sum / self.rate))
                self.remaining = self.rate
                self.weighted_sum = 0
            self.weighted_sum += sample * available
            self.remaining -= available
        return output or None

    def close(self):
        # Closing an active PortAudio stream discards pending device buffers.
        self.stream.close()
        self.closed = True


class Inference:
    def __init__(self, model):
        self.model = model
        self.jobs = Queue()
        self.session = None
        Thread(target=self.run, daemon=True).start()

    def run(self):
        for future, session, samples in iter(self.jobs.get, None):
            if not future.set_running_or_notify_cancel():
                continue
            try:
                if self.session is not session:
                    self.model.reset_state()
                    self.session = session
                if samples is None:
                    delta = self.model.flush()
                else:
                    normalized = array("f", (sample / 32768 for sample in samples))
                    delta = self.model.transcribe_partial(normalized)
                future.set_result(delta)
            except Exception as error:
                self.session = None
                future.set_exception(error)

    def submit(self, session, samples):
        future = Future()
        self.jobs.put((future, session, samples))
        return future

    def warmup(self):
        # Initialize CUDA kernels on the actual decoding thread before capture.
        # The next session gets fresh state; no warm-up text reaches the UI.
        token = object()
        silence = array("h", [0]) * (RATE * BLOCK_MS // 1000)
        for _ in range(3 * CONTEXT_MS // BLOCK_MS + 1):
            self.submit(token, silence).result()
        self.submit(token, None).result()

    def close(self):
        self.jobs.put(None)


@dataclass
class Session:
    id: str
    source: object
    deadline: float
    ping_deadline: float
    token: object
    text: str = ""
    future: Future | None = None
    stopping: bool = False
    flushing: bool = False
    limit: bool = False
    capture_closed: bool = False

    def close(self):
        if not self.capture_closed:
            self.capture_closed = True
            self.source.close()


def read_commands(stream, commands):
    try:
        for line in stream:
            try:
                command = json.loads(line)
            except (ValueError, UnicodeError):
                command = {}
            commands.put(command if isinstance(command, dict) else {})
    finally:
        commands.put(None)


def serve(inference, open_source, stdin, emit):
    commands = Queue()
    Thread(target=read_commands, args=(stdin, commands), daemon=True).start()
    session = None
    emit("ready")
    try:
        while True:
            try:
                command = commands.get(timeout=0.01)
            except Empty:
                command = {}
                received = False
            else:
                received = True
            if command is None:
                return

            now = monotonic()
            if session and not session.stopping:
                if now >= session.deadline:
                    session.close()
                    session.stopping = session.limit = True
                elif now >= session.ping_deadline:
                    session.close()
                    if session.future is not None:
                        session.future.cancel()
                    emit("error", id=session.id, reason="ping_timeout")
                    session = None

            if received:
                action, session_id = command.get("cmd"), command.get("id")
                if not isinstance(session_id, str):
                    emit("error", id=None, reason="invalid_command")
                elif action == "start":
                    if session is not None:
                        emit("error", id=session_id, reason="session_busy")
                    else:
                        try:
                            source = open_source()
                        except WorkerError as error:
                            emit("error", id=session_id, reason=str(error))
                        except Exception:
                            emit("error", id=session_id, reason="audio_open_failed")
                        else:
                            now = monotonic()
                            session = Session(session_id, source, now + MAX_SECONDS, now + PING_SECONDS, object())
                            emit("started", id=session_id)
                elif action not in ("stop", "cancel", "ping"):
                    emit("error", id=session_id, reason="invalid_command")
                elif session is not None and session.id == session_id:
                    if action == "cancel":
                        session.close()
                        if session.future is not None:
                            session.future.cancel()
                        emit("cancelled", id=session_id)
                        session = None
                    elif action == "stop":
                        session.close()
                        session.stopping = True
                    else:
                        session.ping_deadline = now + PING_SECONDS

            if session is None:
                continue
            try:
                if session.future is not None:
                    if not session.future.done():
                        continue
                    delta = session.future.result()
                    session.future = None
                    session.text += delta
                    if session.flushing:
                        emit("final", id=session.id, text=session.text, limit=session.limit)
                        session = None
                        continue
                    if delta and not session.stopping:
                        emit("partial", id=session.id, text=session.text)

                samples = session.source.poll()
                if samples is None:
                    continue
                if samples:
                    session.future = inference.submit(session.token, samples)
                    continue
                session.close()
                session.stopping = True

                session.flushing = True
                session.future = inference.submit(session.token, None)
            except Exception as error:
                session.close()
                reason = str(error) if isinstance(error, WorkerError) else "recognition_failed"
                emit("error", id=session.id, reason=reason)
                session = None
    finally:
        if session is not None:
            session.close()
            if session.future is not None:
                session.future.cancel()
        inference.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wav", type=Path)
    args = parser.parse_args()
    sys.stdin.reconfigure(encoding="utf-8")
    open_source = Microphone
    if args.wav is not None:
        def open_source():
            return WavSource(args.wav)

    # Reserve the original stdout pipe for JSONL, including during native
    # dependency initialization and interpreter shutdown.
    with os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n") as protocol:
        with open(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), 1)

        def emit(event, **fields):
            line = json.dumps({"event": event, **fields}, ensure_ascii=False)
            print(line, file=protocol, flush=True)

        try:
            inference = Inference(load_recognizer())
            inference.warmup()
        except Exception as error:
            reason = str(error) if isinstance(error, WorkerError) else "model_load_failed"
            emit("error", id=None, reason=reason)
            return 1
        serve(inference, open_source, sys.stdin, emit)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

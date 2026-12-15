"""Background conversion of videos, so an upload doesn't wait while an hour of footage converts.

Each job is a small JSON file in JOBS_DIR. Files (not memory) let every uvicorn worker
process answer for any job. A running job rewrites its file at least every few seconds;
one that stops doing so (the process died) is reported as failed.
"""

import json
import logging
import os
import re
import threading
import time
import uuid
from collections.abc import Callable
from contextlib import suppress

log = logging.getLogger("worker.jobs")

JOBS_DIR = os.getenv("JOBS_DIR", "/tmp/media-jobs")
# Videos converting at once in each worker process. Others wait their turn as "queued".
SLOTS = threading.BoundedSemaphore(max(1, int(os.getenv("VIDEO_JOBS", "1"))))
STALE_SECONDS = 300
KEEP_SECONDS = 24 * 3600
_ID = re.compile(r"^[0-9a-f]{32}$")


def _path(job_id: str) -> str:
    return os.path.join(JOBS_DIR, f"{job_id}.json")


def _write(job_id: str, **state) -> None:
    os.makedirs(JOBS_DIR, exist_ok=True)
    state["updated"] = time.time()
    tmp = _path(job_id) + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f)
    os.replace(tmp, _path(job_id))  # readers never see half a file


def get(job_id: str) -> dict | None:
    if not _ID.match(job_id):
        return None
    try:
        with open(_path(job_id)) as f:
            state = json.load(f)
    except (OSError, ValueError):
        return None
    if state.get("state") in ("queued", "running") and time.time() - state.get("updated", 0) > STALE_SECONDS:
        return {"state": "failed", "error": "Processing stopped. Upload the file again"}
    return state


def _sweep() -> None:
    """Forget jobs finished long ago."""
    with suppress(OSError):
        for name in os.listdir(JOBS_DIR):
            path = os.path.join(JOBS_DIR, name)
            with suppress(OSError):
                if time.time() - os.path.getmtime(path) > KEEP_SECONDS:
                    os.remove(path)


def start(work: Callable[[Callable[[float], None]], dict], on_exit: Callable[[], None]) -> str:
    """Runs work(progress) in the background. It returns the finished result or raises ValueError
    with a message for the person. on_exit always runs afterwards (to remove temp files)."""
    _sweep()
    job_id = uuid.uuid4().hex
    _write(job_id, state="queued", progress=0)

    def run() -> None:
        try:
            # Keep the job looking alive while it waits for a free slot.
            while not SLOTS.acquire(timeout=20):
                _write(job_id, state="queued", progress=0)
            try:
                last = [0.0]

                def progress(p: float) -> None:
                    now = time.monotonic()
                    if now - last[0] >= 1:
                        last[0] = now
                        _write(job_id, state="running", progress=round(p, 3))

                _write(job_id, state="running", progress=0)
                result = work(progress)
                _write(job_id, state="done", progress=1, result=result)
            finally:
                SLOTS.release()
        except ValueError as e:
            _write(job_id, state="failed", error=str(e))
        except Exception:  # noqa: BLE001 - the person gets a plain message, the log gets the detail
            log.exception("job %s failed", job_id)
            _write(job_id, state="failed", error="We couldn't process that file")
        finally:
            on_exit()

    threading.Thread(target=run, name=f"job-{job_id[:8]}", daemon=True).start()
    return job_id

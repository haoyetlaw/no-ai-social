"""Files that arrive in pieces, so a big upload can go on where it stopped.

The API decides who may send what (api/src/routes/uploads.rs). Here each piece is kept in storage
under parts/, where every worker can reach it and a restart doesn't lose it, until all of them are
there and become one file.
"""

import os
import tempfile
from contextlib import suppress

from . import storage

PREFIX = "parts"


class WrongSize(Exception):
    """The connection dropped partway through a piece."""


def key(upload: str, n: int) -> str:
    return f"{PREFIX}/{upload}/{n}"


def keep(upload: str, n: int, path: str, size: int) -> None:
    """Stores one piece. Sending the same piece again replaces it."""
    if os.path.getsize(path) != size:
        raise WrongSize
    storage.put_file(key(upload, n), path, "application/octet-stream")


def join(upload: str, count: int, target: str) -> int:
    """Writes the whole file to `target`, one piece at a time, and returns its size."""
    fd, tmp = tempfile.mkstemp(prefix="piece-")
    os.close(fd)
    try:
        with open(target, "wb") as out:
            for n in range(count):
                storage.get_file(key(upload, n), tmp)
                with open(tmp, "rb") as piece:
                    while chunk := piece.read(1024 * 1024):
                        out.write(chunk)
            return out.tell()
    finally:
        with suppress(OSError):
            os.remove(tmp)


def forget(upload: str, count: int) -> None:
    for n in range(count):
        storage.delete(key(upload, n))

import json
import shutil
import subprocess

import pytest
from fastapi.testclient import TestClient

from app import main, media, storage

client = TestClient(main.app)  # no lifespan: storage isn't touched
KEY = f"videos/{'a' * 32}.mp4"


@pytest.fixture
def stored(monkeypatch, tmp_path):
    """Storage in a folder."""
    path = lambda key: tmp_path / key.replace("/", "-")  # noqa: E731
    monkeypatch.setattr(storage, "exists", lambda key: path(key).exists())
    monkeypatch.setattr(storage, "get_file", lambda key, to: shutil.copy(path(key), to))
    monkeypatch.setattr(storage, "put_file", lambda key, frm, _type: shutil.copy(frm, path(key)))
    return path


def _make(path, *extra):
    video = ["-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=10", "-f", "lavfi", "-i", "sine=duration=1"]
    subprocess.run(["ffmpeg", "-y", "-v", "error", *video, *extra, str(path)], check=True)


def _scrub(key):
    return client.post("/media/scrub", json={"url": f"{storage.PUBLIC_MEDIA_URL}/{key}"}).json()["state"]


def test_an_older_video_loses_its_place_but_not_its_picture(stored):
    _make(stored(KEY), "-metadata", "location=+03.1390+101.6869/", "-metadata:s", "handler_name=My phone")
    before = media.probe(str(stored(KEY)))
    assert "+03.1390" in json.dumps(before)
    assert _scrub(KEY) == "cleaned"
    after = media.probe(str(stored(KEY)))
    assert "+03.1390" not in json.dumps(after) and "My phone" not in json.dumps(after)
    same = ("codec_name", "width", "height", "nb_frames", "bit_rate")
    assert [[s.get(k) for k in same] for s in after["streams"]] == [[s.get(k) for k in same] for s in before["streams"]]
    assert _scrub(KEY) == "clean"


def test_new_uploads_have_nothing_to_remove(stored, tmp_path):
    _make(tmp_path / "in.mp4", "-metadata", "title=Home")
    stored(KEY).write_bytes(media.process_file(str(tmp_path / "in.mp4"), "video/mp4", "in.mp4").data)
    assert _scrub(KEY) == "clean"


def test_broken_missing_and_other_files_are_left_alone(stored):
    stored(KEY).write_bytes(b"not a video")
    assert _scrub(KEY) == "unreadable" and stored(KEY).read_bytes() == b"not a video"
    assert _scrub(f"videos/{'b' * 32}.mp4") == "skipped"
    assert _scrub(f"sealed/{'a' * 32}.bin") == "skipped"
    assert _scrub("../etc/passwd") == "skipped"

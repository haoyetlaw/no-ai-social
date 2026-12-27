import shutil
import uuid

import pytest
from fastapi.testclient import TestClient

from app import jobs, main, storage

client = TestClient(main.app)
UPLOAD = str(uuid.uuid4())


@pytest.fixture
def stored(monkeypatch, tmp_path):
    """Storage in a folder. The app's startup (which needs real storage) doesn't run."""

    def path_of(key):
        return tmp_path / key.replace("/", "_")

    def put_file(key, path, content_type):
        shutil.copy(path, path_of(key))
        return f"/media/{key}"

    monkeypatch.setattr(storage, "put_file", put_file)
    monkeypatch.setattr(storage, "get_file", lambda key, path: shutil.copy(path_of(key), path))
    monkeypatch.setattr(storage, "delete", lambda key: path_of(key).unlink(missing_ok=True))
    return lambda: {p.name: p.read_bytes() for p in tmp_path.iterdir()}


def send(n, data, size=None):
    return client.post(f"/pieces/{UPLOAD}/{n}", params={"size": size or len(data)}, content=data)


def join(**body):
    return client.post(f"/pieces/{UPLOAD}", json={"sealed": True, **body})


def test_pieces_become_the_file_they_came_from(stored):
    assert send(1, b"world").status_code == 200
    assert send(0, b"never mind").status_code == 200
    assert send(0, b"hello ").status_code == 200  # sent again after a dropped connection
    url = join(count=2, size=11).json()["url"]
    assert url.startswith("/media/sealed/")
    # The pieces are gone, the file is there.
    assert list(stored().values()) == [b"hello world"]


def test_a_piece_that_was_cut_off_is_refused(stored):
    assert send(0, b"half", size=8).status_code == 400
    assert send(0, b"too much", size=4).status_code == 400
    assert client.post(f"/pieces/{UPLOAD}/0", params={"size": main.MAX_PIECE_BYTES + 1}, content=b"x").status_code == 400
    assert stored() == {}


def test_a_file_of_the_wrong_size_is_not_stored(stored):
    send(0, b"hello")
    assert join(count=1, size=6).status_code == 400
    assert list(stored().values()) == [b"hello"]


def test_files_that_are_not_media_are_refused(stored):
    send(0, b"MZ")
    res = join(count=1, size=2, sealed=False, content_type="application/x-msdownload", filename="a.exe")
    assert res.status_code == 400


def test_a_video_is_put_together_in_the_background(stored, monkeypatch):
    seen = []
    monkeypatch.setattr(jobs, "start", lambda work, on_exit: (seen.append(work(None)), on_exit(), "job1")[-1])

    def convert(path, content_type, filename, size, progress):
        with open(path, "rb") as f:
            return {"bytes": f.read(), "type": content_type, "size": size}

    monkeypatch.setattr(main, "_convert_upload", convert)
    send(0, b"mo")
    send(1, b"vie")
    res = join(count=2, size=5, sealed=False, content_type="video/mp4", filename="a.mp4")
    assert res.json() == {"job": "job1"}
    assert seen == [{"bytes": b"movie", "type": "video/mp4", "size": 5}]
    assert stored() == {}


def test_a_cancelled_upload_leaves_nothing(stored):
    send(0, b"a")
    send(1, b"b")
    assert client.delete(f"/pieces/{UPLOAD}", params={"count": 2}).status_code == 200
    assert stored() == {}

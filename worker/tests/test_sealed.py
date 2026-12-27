import pytest
from fastapi.testclient import TestClient

from app import main, storage


@pytest.fixture
def stored(monkeypatch):
    """Storage in memory. The app's startup (which needs real storage) doesn't run."""
    files = {}

    def put_file(key, path, content_type):
        with open(path, "rb") as f:
            files[key] = (f.read(), content_type)
        return f"/media/{key}"

    monkeypatch.setattr(storage, "put_file", put_file)
    monkeypatch.setattr(storage, "delete", lambda key: files.pop(key, None))
    return files


client = TestClient(main.app)


def test_sealed_files_are_stored_as_sent(stored):
    data = bytes(range(256)) * 20
    url = client.post("/media/sealed", files={"file": ("blob", data)}).json()["url"]
    assert url.startswith("/media/sealed/")
    assert stored[url.removeprefix("/media/")] == (data, "application/octet-stream")


def test_empty_and_oversized_sealed_files_are_refused(stored, monkeypatch):
    assert client.post("/media/sealed", files={"file": ("blob", b"")}).status_code == 400
    monkeypatch.setattr(main, "MAX_SEALED_BYTES", 10)
    assert client.post("/media/sealed", files={"file": ("blob", b"x" * 11)}).status_code == 400
    assert stored == {}


def test_delete_only_touches_sealed_files(stored):
    sealed = f"sealed/{'a' * 32}.bin"
    others = ["photos/b.jpg", "sealed/../photos/b.jpg", f"sealed/{'a' * 32}.bin.jpg"]
    stored.update({k: (b"", "") for k in [sealed, *others]})
    res = client.post("/media/sealed/delete", json={"urls": [f"/media/{k}" for k in [sealed, *others]] + ["https://else/x"]})
    assert res.json() == {"deleted": 1}
    assert list(stored) == others

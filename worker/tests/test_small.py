import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import main, media, storage

client = TestClient(main.app)  # no lifespan: storage isn't touched
KEY = f"images/{'a' * 32}.jpg"
SMALL = f"images/{'a' * 32}_s.jpg"


@pytest.fixture
def stored(monkeypatch):
    """Storage in memory."""
    files = {}

    def put(key, data, _type):
        files[key] = data
        return f"{storage.PUBLIC_MEDIA_URL}/{key}"

    monkeypatch.setattr(storage, "get", files.get)
    monkeypatch.setattr(storage, "put", put)
    return files


def _photo(size):
    out = io.BytesIO()
    Image.effect_noise(size, 80).convert("RGB").save(out, "JPEG", quality=85)
    return out.getvalue()


def _small(key):
    r = client.post("/media/small", json={"url": f"{storage.PUBLIC_MEDIA_URL}/{key}"})
    assert r.status_code == 200
    return r.json()


def test_an_older_photo_gets_a_smaller_version_and_stays_as_it_is(stored):
    before = stored[KEY] = _photo((1440, 960))
    made = {"state": "made", "variant": {"height": 533, "url": f"/media/{SMALL}"}}
    assert _small(KEY) == made
    assert stored[KEY] == before and set(stored) == {KEY, SMALL}
    assert Image.open(io.BytesIO(stored[SMALL])).size == (media.IMAGE_SMALL_SIDE, 533)
    assert len(stored[SMALL]) < len(before) * 0.7
    # Asked again, such as when the answer got lost.
    assert _small(KEY) == made and stored[KEY] == before


def test_a_photo_that_would_hardly_get_smaller_keeps_one_version(stored):
    stored[KEY] = _photo((800, 600))
    assert _small(KEY) == {"state": "enough"} and set(stored) == {KEY}


def test_broken_missing_and_other_files_are_left_alone(stored):
    stored[KEY] = b"not a photo"
    assert _small(KEY) == {"state": "unreadable"}
    others = [f"images/{'b' * 32}.jpg", f"images/{'a' * 32}_t.jpg", f"avatars/{'a' * 32}.jpg", "../etc/passwd"]
    for key in others:
        assert _small(key) == {"state": "skipped"}
    assert stored == {KEY: b"not a photo"}

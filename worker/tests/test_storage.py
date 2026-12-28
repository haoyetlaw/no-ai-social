import pytest
from botocore.exceptions import ClientError

from app import storage


def test_default_storage_keys_only_in_test_mode(monkeypatch):
    monkeypatch.setenv("S3_ACCESS_KEY", "localkey")
    monkeypatch.setenv("S3_SECRET_KEY", "a-real-secret")
    monkeypatch.setenv("DEV_MODE", "true")
    storage.check_keys()
    monkeypatch.setenv("DEV_MODE", "false")
    with pytest.raises(SystemExit, match="S3_ACCESS_KEY"):
        storage.check_keys()
    monkeypatch.setenv("S3_ACCESS_KEY", "a-real-key")
    storage.check_keys()


def test_deleting_a_photo_takes_its_smaller_version_along(monkeypatch):
    gone = []
    monkeypatch.setattr(storage, "_client", type("S3", (), {"delete_object": staticmethod(lambda Bucket, Key: gone.append(Key))}))
    photo, clip = "a" * 32, "b" * 32
    assert storage.delete_uploads([f"/media/images/{photo}.jpg", f"/media/videos/{clip}.mp4", "/media/other/x.jpg"]) == 2
    assert sorted(gone) == [f"images/{photo}.jpg", f"images/{photo}_s.jpg", f"videos/{clip}.mp4"]


def _s3_that_says(monkeypatch, code):
    def get_object(Bucket, Key):
        raise ClientError({"Error": {"Code": code}}, "GetObject")

    monkeypatch.setattr(storage, "_client", type("S3", (), {"get_object": staticmethod(get_object)}))


def test_a_file_that_is_gone_is_told_apart_from_storage_in_trouble(monkeypatch):
    _s3_that_says(monkeypatch, "NoSuchKey")
    assert storage.get("images/x.jpg") is None
    _s3_that_says(monkeypatch, "InternalError")
    with pytest.raises(ClientError):
        storage.get("images/x.jpg")

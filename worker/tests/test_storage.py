import pytest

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

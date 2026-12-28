"""Object storage (SeaweedFS locally, any S3-compatible service such as S3 or R2 in production)."""

import json
import logging
import os
import re
import time

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError, EndpointConnectionError

log = logging.getLogger("worker.storage")

BUCKET = os.getenv("S3_BUCKET", "media")
PUBLIC_MEDIA_URL = os.getenv("PUBLIC_MEDIA_URL", "/media").rstrip("/")

_client = boto3.client(
    "s3",
    endpoint_url=os.getenv("S3_ENDPOINT", "http://localhost:8333"),
    aws_access_key_id=os.getenv("S3_ACCESS_KEY", "localkey"),
    aws_secret_access_key=os.getenv("S3_SECRET_KEY", "localsecret"),
    region_name=os.getenv("S3_REGION", "us-east-1"),
    config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
)


def check_keys() -> None:
    """Refuses the storage keys everyone can read on GitHub, except in test mode."""
    if os.getenv("DEV_MODE", "true") == "true":
        return
    if os.getenv("S3_ACCESS_KEY", "localkey") == "localkey" or os.getenv("S3_SECRET_KEY", "localsecret") == "localsecret":
        raise SystemExit("Set your own S3_ACCESS_KEY and S3_SECRET_KEY when DEV_MODE is off (openssl rand -hex 32)")


def ensure_bucket(retries: int = 30) -> None:
    """Create the media bucket and let anyone read its files (they are public posts and photos)."""
    for attempt in range(retries):
        try:
            try:
                _client.head_bucket(Bucket=BUCKET)
            except ClientError:
                _client.create_bucket(Bucket=BUCKET)
            # Local storage grants public read in storage/s3.json. On real S3, a bucket policy does it.
            policy = {
                "Version": "2012-10-17",
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Principal": {"AWS": ["*"]},
                        "Action": ["s3:GetObject"],
                        "Resource": [f"arn:aws:s3:::{BUCKET}/*"],
                    }
                ],
            }
            try:
                _client.put_bucket_policy(Bucket=BUCKET, Policy=json.dumps(policy))
            except ClientError as e:
                log.info("bucket policy not set (%s); relying on storage config", e.response["Error"].get("Code"))
            log.info("bucket %s ready", BUCKET)
            return
        except (EndpointConnectionError, ClientError) as e:
            log.info("waiting for storage (%s): %s", attempt + 1, e)
            time.sleep(2)
    raise RuntimeError("object storage is not reachable")


def put(key: str, data: bytes, content_type: str) -> str:
    _client.put_object(
        Bucket=BUCKET,
        Key=key,
        Body=data,
        ContentType=content_type,
        CacheControl="public, max-age=31536000, immutable",
    )
    return f"{PUBLIC_MEDIA_URL}/{key}"


def exists(key: str) -> bool:
    try:
        _client.head_object(Bucket=BUCKET, Key=key)
        return True
    except ClientError:
        return False


def put_file(key: str, path: str, content_type: str) -> str:
    """Stores a file from disk in parts, so big videos never sit in memory."""
    _client.upload_file(
        path,
        BUCKET,
        key,
        ExtraArgs={"ContentType": content_type, "CacheControl": "public, max-age=31536000, immutable"},
    )
    return f"{PUBLIC_MEDIA_URL}/{key}"


def key_of(url: str) -> str:
    """The storage key behind one of our own media URLs."""
    prefix = f"{PUBLIC_MEDIA_URL}/"
    return url[len(prefix) :] if url.startswith(prefix) else ""


# What the API may ask to delete: files made from uploads. Never the shared sample GIFs, and never
# folders other parts of the app look after themselves.
_UPLOAD_KEY = re.compile(r"^(images|videos|videos/covers|audio|avatars|stickers)/[0-9a-f]{32}(_[0-9a-z]+)?\.[0-9a-z]+$")


def delete_uploads(urls: list[str]) -> int:
    """Deletes stored uploads by address and returns how many. Anything else is skipped."""
    keys = [k for k in map(key_of, urls) if _UPLOAD_KEY.match(k)]
    # Photos uploaded on 28 December 2026 have a smaller version that the API didn't note down.
    small = [k.replace(".jpg", "_s.jpg") for k in keys if re.fullmatch(r"images/[0-9a-f]{32}\.jpg", k)]
    for key in {*keys, *small}:
        # Deleting a file that is already gone is fine, so a retry is too.
        _client.delete_object(Bucket=BUCKET, Key=key)
    return len(keys)


def get_file(key: str, path: str) -> None:
    """Downloads a stored file to disk in parts."""
    _client.download_file(BUCKET, key, path)


def delete(key: str) -> None:
    """Deletes a stored file. Deleting one that is already gone is fine."""
    _client.delete_object(Bucket=BUCKET, Key=key)


if __name__ == "__main__":  # run before the server starts (see the Dockerfile)
    check_keys()

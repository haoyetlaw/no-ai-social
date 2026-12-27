"""Object storage (SeaweedFS locally, any S3-compatible service such as S3 or R2 in production)."""

import json
import logging
import os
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


def get_file(key: str, path: str) -> None:
    """Downloads a stored file to disk in parts."""
    _client.download_file(BUCKET, key, path)


def delete(key: str) -> None:
    """Deletes a stored file. Deleting one that is already gone is fine."""
    _client.delete_object(Bucket=BUCKET, Key=key)

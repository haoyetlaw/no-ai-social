"""Media worker: the API sends it every upload to check, convert and store.

It only listens on the private Docker network; the API is the only caller.
"""

import logging
import os
import shutil
import tempfile
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from . import images, jobs, media, sample_content, samples, storage

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("worker")

MAX_AVATAR_BYTES = 8 * 1024 * 1024
CHUNK = 1024 * 1024


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await run_in_threadpool(storage.ensure_bucket)
    await run_in_threadpool(samples.ensure_samples)
    yield


app = FastAPI(title="media worker", lifespan=lifespan, docs_url=None, redoc_url=None)


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/images/avatar")
async def avatar(file: UploadFile = File(...)):
    data = await file.read(MAX_AVATAR_BYTES + 1)
    if len(data) > MAX_AVATAR_BYTES:
        raise HTTPException(400, "Photos can be at most 8 MB")
    try:
        key, jpeg = await run_in_threadpool(images.make_avatar, data)
    except images.BadImage as e:
        raise HTTPException(400, str(e)) from e
    url = await run_in_threadpool(storage.put, key, jpeg, "image/jpeg")
    return {"url": url}


@app.post("/images/sticker")
async def sticker(file: UploadFile = File(...)):
    """A sticker keeps its transparent background."""
    data = await file.read(MAX_AVATAR_BYTES + 1)
    if len(data) > MAX_AVATAR_BYTES:
        raise HTTPException(400, "Stickers can be at most 8 MB")
    try:
        key, png = await run_in_threadpool(images.make_sticker, data)
    except images.BadImage as e:
        raise HTTPException(400, str(e)) from e
    url = await run_in_threadpool(storage.put, key, png, "image/png")
    return {"url": url}


def _store(result: media.Output, size: int) -> dict:
    if result.path:
        url = storage.put_file(result.key, result.path, result.content_type)
    else:
        url = storage.put(result.key, result.data or b"", result.content_type)
    thumb_url = None
    if result.thumb and result.thumb_key:
        thumb_url = storage.put(result.thumb_key, result.thumb, "image/jpeg")
    variants = []
    for p, path in result.variants or []:
        key = result.key.replace(".mp4", f"_{p}.mp4")
        variants.append({"height": p, "url": storage.put_file(key, path, result.content_type)})
    log.info("stored %s %s (%d bytes in, %d smaller versions)", result.media_type, result.key, size, len(variants))
    return {**result.meta(), "url": url, "thumb_url": thumb_url, "variants": variants}


def _convert_and_store(path: str, content_type: str, filename: str, size: int, progress=None) -> dict:
    with media.converted(path, content_type, filename, progress) as result:
        return _store(result, size)


@app.post("/media/process")
async def process(file: UploadFile = File(...)):
    """Accepts a photo, video or audio file.

    Photos and audio are converted right away: the answer is where the file is stored and its
    details. Videos convert in the background: the answer is {"job": id}; ask /jobs/{id}.
    """
    fd, tmp = tempfile.mkstemp(prefix="upload-")
    size = 0
    handed_off = False
    content_type, filename = file.content_type or "", file.filename or ""
    try:
        with os.fdopen(fd, "wb") as out:
            while chunk := await file.read(CHUNK):
                size += len(chunk)
                if size > media.MAX_VIDEO_BYTES:
                    raise HTTPException(400, "Files can be at most 1 GB")
                out.write(chunk)
        if size == 0:
            raise HTTPException(400, "That file is empty")
        try:
            kind = media.kind_of(content_type, filename)
        except media.BadMedia as e:
            raise HTTPException(400, str(e)) from e
        if kind == "video":
            job_id = jobs.start(
                lambda progress: _convert_and_store(tmp, content_type, filename, size, progress),
                lambda: os.path.exists(tmp) and os.remove(tmp),
            )
            handed_off = True
            return {"job": job_id}
        try:
            return await run_in_threadpool(_convert_and_store, tmp, content_type, filename, size)
        except media.BadMedia as e:
            raise HTTPException(400, str(e)) from e
    finally:
        if not handed_off:
            with suppress(OSError):
                os.remove(tmp)


@app.get("/jobs/{job_id}")
def job(job_id: str):
    """{"state": "queued" | "running" | "done" | "failed", "progress": 0..1, "result": {...}, "error": "..."}"""
    state = jobs.get(job_id)
    if state is None:
        raise HTTPException(404, "No such job")
    return state


class SampleRequest(BaseModel):
    kind: str  # photo, video (long), short, avatar
    seed: int = 0
    title: str = ""
    sub: str = ""
    seconds: int = 20


def _make_sample(req: SampleRequest) -> dict:
    if req.kind == "avatar":
        _key, jpeg = images.make_avatar(sample_content.avatar(req.seed, req.title or "H"))
        return {"url": storage.put(_key, jpeg, "image/jpeg")}
    if req.kind == "photo":
        fd, path = tempfile.mkstemp(prefix="sample-", suffix=".jpg")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(sample_content.photo(req.seed))
            return _convert_and_store(path, "image/jpeg", "sample.jpg", os.path.getsize(path))
        finally:
            with suppress(OSError):
                os.remove(path)
    if req.kind in ("video", "short"):
        seconds = max(3, min(req.seconds, 600))
        path = sample_content.video(req.seed, req.kind, req.title, req.sub, seconds)
        try:
            return _convert_and_store(path, "video/mp4", "sample.mp4", os.path.getsize(path))
        finally:
            shutil.rmtree(os.path.dirname(path), ignore_errors=True)
    raise HTTPException(400, "Unknown sample kind")


@app.post("/samples/make")
async def make_sample(req: SampleRequest):
    """Draws one sample photo, video, short or avatar, converts it like an upload and stores it.

    Answers like /media/process does for a finished file. Videos take a while: the caller waits.
    """
    try:
        return await run_in_threadpool(_make_sample, req)
    except media.BadMedia as e:
        raise HTTPException(400, str(e)) from e

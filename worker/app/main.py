"""Media worker: the API sends it every upload to check, convert and store.

It only listens on the private Docker network; the API is the only caller.
"""

import base64
import logging
import os
import re
import shutil
import tempfile
import time
import uuid
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from . import ai_label, images, jobs, media, pieces, sample_content, samples, storage

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("worker")

MAX_AVATAR_BYTES = 8 * 1024 * 1024
CHUNK = 1024 * 1024
# Uploaded videos are kept as sent for a while, so an edit (trim, crop) starts from the full-quality
# original instead of converting the converted file again. 0 turns this off.
ORIGINALS_DIR = os.getenv("ORIGINALS_DIR", "/tmp/media-originals")
KEEP_ORIGINALS_HOURS = float(os.getenv("KEEP_ORIGINALS_HOURS", "6"))
_VIDEO_KEY = re.compile(r"^videos/([0-9a-f]{32})\.mp4$")
_SCRUB_KEY = re.compile(r"^(videos/[0-9a-f]{32}(_\d+)?\.mp4|audio/[0-9a-f]{32}\.m4a)$")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await run_in_threadpool(storage.ensure_bucket)
    await run_in_threadpool(samples.ensure_samples)
    yield


app = FastAPI(title="media worker", lifespan=lifespan, docs_url=None, redoc_url=None)


@app.get("/health")
def health():
    return {"ok": True}


async def _picture(file: UploadFile, too_big: str) -> tuple[bytes, str]:
    """A picture shown as someone's own (their photo, a sticker, a cover), and what it says about AI.

    Ones that say AI made them are refused here: unlike other uploads, they go up as they're sent.
    """
    data = await file.read(MAX_AVATAR_BYTES + 1)
    if len(data) > MAX_AVATAR_BYTES:
        raise HTTPException(400, too_big)
    label = ai_label.of(data)
    if label == ai_label.GENERATED:
        # The same words as refuse_generated in the API.
        raise HTTPException(
            400,
            "This file says AI made it, and Human is for things people made. If that's wrong, write to us from Help",
        )
    return data, label


@app.post("/images/avatar")
async def avatar(file: UploadFile = File(...)):
    data, _ = await _picture(file, "Photos can be at most 8 MB")
    try:
        key, jpeg = await run_in_threadpool(images.make_avatar, data)
    except images.BadImage as e:
        raise HTTPException(400, str(e)) from e
    url = await run_in_threadpool(storage.put, key, jpeg, "image/jpeg")
    return {"url": url}


@app.post("/images/sticker")
async def sticker(file: UploadFile = File(...)):
    """A sticker keeps its transparent background."""
    data, _ = await _picture(file, "Stickers can be at most 8 MB")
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
    if result.small:
        p, jpeg = result.small
        variants.append({"height": p, "url": storage.put(storage.small_key(result.key), jpeg, "image/jpeg")})
    log.info("stored %s %s (%d bytes in, %d smaller versions)", result.media_type, result.key, size, len(variants))
    return {**result.meta(), "url": url, "thumb_url": thumb_url, "variants": variants}


def _convert_and_store(path: str, content_type: str, filename: str, size: int, progress=None, edit=None) -> dict:
    with media.converted(path, content_type, filename, progress, edit) as result:
        return _store(result, size)


def _original_path(key: str) -> str | None:
    m = _VIDEO_KEY.match(key)
    return os.path.join(ORIGINALS_DIR, m.group(1)) if m else None


def _keep_original(src: str, stored: dict) -> None:
    """Moves an uploaded video's original next to the others, and forgets old ones."""
    if KEEP_ORIGINALS_HOURS <= 0:
        return
    target = _original_path(storage.key_of(stored.get("url") or ""))
    if not target:
        return
    os.makedirs(ORIGINALS_DIR, exist_ok=True)
    with suppress(OSError):
        shutil.move(src, target)
    with suppress(OSError):
        for name in os.listdir(ORIGINALS_DIR):
            path = os.path.join(ORIGINALS_DIR, name)
            with suppress(OSError):
                if time.time() - os.path.getmtime(path) > KEEP_ORIGINALS_HOURS * 3600:
                    os.remove(path)


def _convert_upload(path: str, content_type: str, filename: str, size: int, progress) -> dict:
    stored = _convert_and_store(path, content_type, filename, size, progress)
    if stored.get("media_type") == "video":
        _keep_original(path, stored)
    return stored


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
                lambda progress: _convert_upload(tmp, content_type, filename, size, progress),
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


_SEALED_KEY = re.compile(r"^sealed/[0-9a-f]{32}\.bin$")
MAX_SEALED_BYTES = 101 * 1024 * 1024


@app.post("/media/sealed")
async def store_sealed(file: UploadFile = File(...)):
    """Stores a file that was encrypted in the browser, exactly as sent. Nothing here can read it."""
    fd, tmp = tempfile.mkstemp(prefix="sealed-")
    size = 0
    try:
        with os.fdopen(fd, "wb") as out:
            while chunk := await file.read(CHUNK):
                size += len(chunk)
                if size > MAX_SEALED_BYTES:
                    raise HTTPException(400, "Files in encrypted chats can be at most 100 MB")
                out.write(chunk)
        if size == 0:
            raise HTTPException(400, "That file is empty")
        key = f"sealed/{uuid.uuid4().hex}.bin"
        return {"url": await run_in_threadpool(storage.put_file, key, tmp, "application/octet-stream")}
    finally:
        with suppress(OSError):
            os.remove(tmp)


MAX_PIECE_BYTES = 16 * 1024 * 1024


@app.post("/pieces/{upload}/{n}")
async def keep_piece(upload: uuid.UUID, n: int, size: int, request: Request):
    """Keeps piece number `n` (from 0) of a file that is sent in pieces. The body is the piece."""
    if not 0 < size <= MAX_PIECE_BYTES or n < 0:
        raise HTTPException(400, "That piece is too big")
    fd, tmp = tempfile.mkstemp(prefix="piece-")
    got = 0
    try:
        with os.fdopen(fd, "wb") as out:
            async for chunk in request.stream():
                got += len(chunk)
                if got > size:
                    raise HTTPException(400, "That piece is too big")
                out.write(chunk)
        try:
            await run_in_threadpool(pieces.keep, upload.hex, n, tmp, size)
        except pieces.WrongSize as e:
            raise HTTPException(400, "The upload was cut off. Try again") from e
        return {"ok": True}
    finally:
        with suppress(OSError):
            os.remove(tmp)


class JoinRequest(BaseModel):
    count: int = Field(gt=0, le=1000)
    size: int = Field(gt=0, le=media.MAX_VIDEO_BYTES)
    content_type: str = ""
    filename: str = ""
    sealed: bool = False


@app.post("/pieces/{upload}")
def join_pieces(upload: uuid.UUID, req: JoinRequest):
    """Makes the pieces into the file they came from, then treats it like any other upload.

    Answers like /media/process, or like /media/sealed for an encrypted file. If storage fails
    halfway the pieces are still there, and this can be asked again.
    """
    kind = None
    if not req.sealed:
        try:
            kind = media.kind_of(req.content_type, req.filename)
        except media.BadMedia as e:
            raise HTTPException(400, str(e)) from e
    fd, tmp = tempfile.mkstemp(prefix="upload-")
    os.close(fd)

    def clean() -> None:
        with suppress(OSError):
            os.remove(tmp)

    def join() -> None:
        if pieces.join(upload.hex, req.count, tmp) != req.size:
            raise media.BadMedia("Part of the file went missing. Upload it again")

    if kind == "video":

        def convert(progress) -> dict:
            join()
            pieces.forget(upload.hex, req.count)
            return _convert_upload(tmp, req.content_type, req.filename, req.size, progress)

        return {"job": jobs.start(convert, clean)}
    try:
        join()
        if req.sealed:
            stored = {"url": storage.put_file(f"sealed/{uuid.uuid4().hex}.bin", tmp, "application/octet-stream")}
        else:
            stored = _convert_and_store(tmp, req.content_type, req.filename, req.size)
        pieces.forget(upload.hex, req.count)
        return stored
    except media.BadMedia as e:
        raise HTTPException(400, str(e)) from e
    finally:
        clean()


@app.delete("/pieces/{upload}")
def forget_pieces(upload: uuid.UUID, count: int):
    """Deletes the pieces of an upload that was cancelled or left behind."""
    pieces.forget(upload.hex, min(count, 1000))
    return {"ok": True}


class DeleteRequest(BaseModel):
    urls: list[str]


@app.post("/media/sealed/delete")
def delete_sealed(req: DeleteRequest):
    """Deletes encrypted files. Any other stored file is left alone."""
    keys = [k for u in req.urls if _SEALED_KEY.match(k := storage.key_of(u))]
    for key in keys:
        storage.delete(key)
    return {"deleted": len(keys)}


@app.get("/jobs/{job_id}")
def job(job_id: str):
    """{"state": "queued" | "running" | "done" | "failed", "progress": 0..1, "result": {...}, "error": "..."}"""
    state = jobs.get(job_id)
    if state is None:
        raise HTTPException(404, "No such job")
    return state


class Crop(BaseModel):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)


class EditRequest(BaseModel):
    """Trims, turns and crops one of our own stored videos. Times are in ms of the original."""

    url: str
    start_ms: int = Field(default=0, ge=0)
    end_ms: int | None = Field(default=None, ge=0)
    crop: Crop | None = None
    turn: int = 0
    flip: bool = False
    mute: bool = False
    # A see-through PNG with the person's words, in base64.
    overlay: str | None = Field(default=None, max_length=media.MAX_OVERLAY_BYTES * 4 // 3 + 4)


@app.post("/media/edit")
def edit(req: EditRequest):
    """Makes a new video from a stored one, changed as asked. Answers {"job": id} like an upload."""
    key = storage.key_of(req.url)
    if not _VIDEO_KEY.match(key):
        raise HTTPException(400, "Only uploaded videos can be edited")
    try:
        overlay = base64.b64decode(req.overlay, validate=True) if req.overlay else None
    except ValueError as e:
        raise HTTPException(400, "We couldn't put the text on that video") from e
    crop = (req.crop.x, req.crop.y, req.crop.w, req.crop.h) if req.crop else None
    change = media.Edit(req.start_ms, req.end_ms, crop, req.turn, req.flip, req.mute, overlay)
    try:
        change.check()
    except media.BadMedia as e:
        raise HTTPException(400, str(e)) from e
    original = _original_path(key)
    fd, tmp = tempfile.mkstemp(prefix="edit-")
    os.close(fd)

    def work(progress) -> dict:
        if original and os.path.exists(original):
            source = original
        else:
            storage.get_file(key, tmp)
            source = tmp
        return _convert_and_store(source, "video/mp4", "edit.mp4", os.path.getsize(source), progress, change)

    return {"job": jobs.start(work, lambda: os.path.exists(tmp) and os.remove(tmp))}


class ScrubRequest(BaseModel):
    url: str


@app.post("/media/scrub")
def scrub(req: ScrubRequest):
    """Takes the place and device out of a stored video or audio file, under the same address.

    Only for files from before uploads were cleaned right away; see media_scrub.rs in the API.
    """
    key = storage.key_of(req.url)
    if not _SCRUB_KEY.match(key) or not storage.exists(key):
        return {"state": "skipped"}
    with tempfile.TemporaryDirectory(prefix="scrub-") as folder:
        source, target = os.path.join(folder, "in" + key[-4:]), os.path.join(folder, "out" + key[-4:])
        storage.get_file(key, source)
        try:
            if not media.without_metadata(source, target):
                return {"state": "clean"}
        except media.BadMedia as e:
            log.warning("couldn't clean %s: %s", key, e)
            return {"state": "unreadable"}
        storage.put_file(key, target, "video/mp4" if key.endswith(".mp4") else "audio/mp4")
    log.info("cleaned %s", key)
    return {"state": "cleaned"}


class SmallRequest(BaseModel):
    url: str


@app.post("/media/small")
def small(req: SmallRequest):
    """Makes the smaller version of a photo that was stored without one, next to it.

    The photo itself is only read. See media_small.rs in the API.
    """
    key = storage.key_of(req.url)
    photo = storage.get(key) if storage.PHOTO_KEY.match(key) else None
    if photo is None:
        return {"state": "skipped"}
    try:
        made = media.smaller_photo(photo)
    except media.BadMedia as e:
        log.warning("couldn't make %s smaller: %s", key, e)
        return {"state": "unreadable"}
    if made is None:
        return {"state": "enough"}
    height, jpeg = made
    url = storage.put(storage.small_key(key), jpeg, "image/jpeg")
    log.info("made %s smaller (%d bytes, was %d)", key, len(jpeg), len(photo))
    return {"state": "made", "variant": {"height": height, "url": url}}


@app.post("/images/cover")
async def cover(file: UploadFile = File(...)):
    """A video's cover: a frame the person picked, or a picture of their own."""
    data, label = await _picture(file, "Covers can be at most 8 MB")
    try:
        key, jpeg = await run_in_threadpool(images.make_cover, data)
    except images.BadImage as e:
        raise HTTPException(400, str(e)) from e
    url = await run_in_threadpool(storage.put, key, jpeg, "image/jpeg")
    return {"url": url, "ai_label": label}


class DeleteRequest(BaseModel):
    urls: list[str] = Field(max_length=1000)


@app.post("/files/delete")
def delete_files(req: DeleteRequest):
    """Deletes stored uploads nothing shows any more. The API decides which; see housekeeping.rs."""
    n = storage.delete_uploads(req.urls)
    log.info("deleted %d stored files", n)
    return {"deleted": n}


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

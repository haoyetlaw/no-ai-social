"""Checks and converts uploads so every browser can show them.

Photos become JPEGs without location data, videos become H.264 MP4 with a cover frame,
and audio (voice messages, audio comments) becomes AAC in an M4A file.
"""

import io
import json
import os
import shutil
import subprocess
import tempfile
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass

from PIL import Image

from . import ai_label
from .images import BadImage, open_image

MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_VIDEO_BYTES = 1024 * 1024 * 1024
MAX_AUDIO_BYTES = 25 * 1024 * 1024
MAX_VIDEO_SECONDS = 3601
MAX_AUDIO_SECONDS = 301
IMAGE_MAX_SIDE = 1440
# Videos keep up to 1080p (on their short side, so phones' vertical clips and 16:9 both work).
VIDEO_MAX_P = 1080
# Smaller versions for slow connections: long videos (over 3 minutes) get both, short ones only 480p.
VARIANT_PS = (720, 480)
SHORT_VARIANT_PS = (480,)
VARIANTS_AFTER_MS = 180_000
# Photos get one too. It fits a phone's screen in about a third of the bytes.
IMAGE_SMALL_SIDE = 800
THUMB_MAX_SIDE = 480
FFMPEG_TIMEOUT = 600
# A long video gets more time: 10 minutes plus three times its length.
FFMPEG_SECONDS_PER_SECOND = 3

Progress = Callable[[float], None]


class BadMedia(ValueError):
    pass


# A trimmed clip must keep at least this much.
MIN_EDIT_MS = 500
# A crop keeps at least this share of each side.
MIN_CROP = 0.05
# Clockwise degrees, and the ffmpeg filters that turn a picture that far.
_TURNS = {0: "", 90: "transpose=clock,", 180: "hflip,vflip,", 270: "transpose=cclock,"}
# Words on a video are drawn at the size of the finished picture at most.
MAX_OVERLAY_BYTES = 3 * 1024 * 1024
MAX_OVERLAY_SIDE = 4096


@dataclass
class Edit:
    """Changes the person made in the video editor, applied while converting.

    start_ms/end_ms trim the clip (end_ms None means the end). crop is (x, y, w, h), each a share
    (0 to 1) of the picture as it is shown, so phone rotation is already applied. turn (clockwise
    degrees) and then flip (left to right) come before the crop. mute drops the sound. overlay is a
    see-through PNG with the words the person put on the video, stretched over the finished picture.
    """

    start_ms: int = 0
    end_ms: int | None = None
    crop: tuple[float, float, float, float] | None = None
    turn: int = 0
    flip: bool = False
    mute: bool = False
    overlay: bytes | None = None

    def check(self) -> None:
        if self.start_ms < 0 or (self.end_ms is not None and self.end_ms - self.start_ms < MIN_EDIT_MS):
            raise BadMedia("Keep at least half a second of the video")
        if self.turn not in _TURNS:
            raise BadMedia("Videos turn in quarters")
        if self.crop is not None:
            x, y, w, h = self.crop
            if not (x >= 0 and y >= 0 and MIN_CROP <= w <= 1 and MIN_CROP <= h <= 1):
                raise BadMedia("That crop doesn't fit the video")
            if x + w > 1.001 or y + h > 1.001:
                raise BadMedia("That crop doesn't fit the video")

    def frame_filter(self) -> str:
        """The turn, flip and crop, as the start of an ffmpeg filter chain."""
        first = _TURNS[self.turn] + ("hflip," if self.flip else "")
        if self.crop is None:
            return first
        x, y, w, h = self.crop
        # Even sizes, as H.264 needs, and never past the edge.
        cw = f"trunc(iw*{min(w, 1):.6f}/2)*2"
        ch = f"trunc(ih*{min(h, 1):.6f}/2)*2"
        return first + f"crop={cw}:{ch}:'min(trunc(iw*{x:.6f}),iw-ow)':'min(trunc(ih*{y:.6f}),ih-oh)',"


@dataclass
class Output:
    """A converted file ready to store."""

    media_type: str
    key: str
    data: bytes | None
    content_type: str
    thumb_key: str | None = None
    thumb: bytes | None = None
    width: int | None = None
    height: int | None = None
    duration_ms: int | None = None
    # Big results (videos) stay on disk instead of in memory; see converted().
    path: str | None = None
    # Smaller versions of a video: (p, path on disk), largest first.
    variants: list[tuple[int, str]] | None = None
    # A smaller version of a photo: (its short side, the JPEG).
    small: tuple[int, bytes] | None = None
    # What the file said about AI before that was taken out; see ai_label.py.
    ai_label: str = ""

    def meta(self) -> dict:
        d = asdict(self)
        for k in ("data", "thumb", "key", "thumb_key", "content_type", "path", "variants", "small"):
            d.pop(k)
        return d


def kind_of(content_type: str, filename: str) -> str:
    ct = (content_type or "").lower()
    for kind in ("image", "video", "audio"):
        if ct.startswith(kind + "/"):
            return kind
    name = (filename or "").lower()
    if name.endswith((".jpg", ".jpeg", ".png", ".webp", ".heic", ".gif")):
        return "image"
    if name.endswith((".mp3", ".m4a", ".ogg", ".oga", ".wav", ".aac", ".opus", ".weba")):
        return "audio"
    if name.endswith((".mp4", ".mov", ".webm", ".mkv", ".m4v")):
        return "video"
    raise BadMedia("Upload a photo, video or audio file")


def _jpeg(img: Image.Image, max_side: int, quality: int = 85) -> tuple[bytes, int, int]:
    img = img.copy()
    img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=quality, optimize=True, progressive=True)
    return out.getvalue(), img.width, img.height


def process_image(data: bytes) -> Output:
    if len(data) > MAX_IMAGE_BYTES:
        raise BadMedia("Photos can be at most 20 MB")
    try:
        img = open_image(data)
    except BadImage as e:
        raise BadMedia(str(e)) from e
    full, w, h = _jpeg(img, IMAGE_MAX_SIDE)
    thumb, _, _ = _jpeg(img, THUMB_MAX_SIDE, 80)
    base = uuid.uuid4().hex
    out = Output("image", f"images/{base}.jpg", full, "image/jpeg", f"images/{base}_t.jpg", thumb, w, h)
    out.small = _smaller(img, len(full))
    return out


def _smaller(img: Image.Image, full_bytes: int) -> tuple[int, bytes] | None:
    """The version for slow connections: (its short side, the JPEG). None when one version is enough."""
    if max(img.size) <= IMAGE_SMALL_SIDE:
        return None
    small, w, h = _jpeg(img, IMAGE_SMALL_SIDE, 78)
    # Some drawings barely get smaller.
    return (min(w, h), small) if len(small) < full_bytes * 0.7 else None


def smaller_photo(stored: bytes) -> tuple[int, bytes] | None:
    """The same for a photo that was converted and stored before."""
    try:
        return _smaller(open_image(stored), len(stored))
    except BadImage as e:
        raise BadMedia(str(e)) from e


# Phones write where a video was filmed, and on what, into the file. None of it is passed on.
NO_METADATA = ["-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1"]


# Tags every converted file has, which say nothing about the person.
_PLAIN_TAGS = {"major_brand", "minor_version", "compatible_brands", "encoder", "vendor_id", "language"}
_PLAIN_HANDLERS = {"VideoHandler", "SoundHandler"}


def says_too_much(info: dict) -> bool:
    """Whether a probed file has tags of its own, such as where it was filmed."""
    tags = [info.get("format", {}).get("tags", {}), *(s.get("tags", {}) for s in info.get("streams", []))]
    return any(k not in _PLAIN_TAGS and not (k == "handler_name" and v in _PLAIN_HANDLERS) for t in tags for k, v in t.items())


def without_metadata(src: str, target: str) -> bool:
    """Copies a converted file without its tags and without converting it again.

    Answers False, making nothing, when it has none.
    """
    before = probe(src)
    if not says_too_much(before):
        return False
    cmd = ["ffmpeg", "-y", "-v", "error", "-protocol_whitelist", "file", "-i", src, "-map", "0:v?", "-map", "0:a?"]
    if _run([*cmd, "-c", "copy", *NO_METADATA, "-movflags", "+faststart", target]).returncode != 0:
        raise BadMedia("We couldn't copy that file")
    after = probe(target)
    if says_too_much(after) or abs(_duration_ms(after) - _duration_ms(before)) > 250:
        raise BadMedia("The copy came out wrong")
    return True


def _run(cmd: list[str], timeout: float = FFMPEG_TIMEOUT) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as e:
        raise BadMedia("That file took too long to process") from e


def _run_with_progress(cmd: list[str], total_ms: int, timeout: float, progress: Progress | None) -> int:
    """Runs ffmpeg, reporting how far through the file it is (0..1). Returns the exit code."""
    if progress is None or total_ms <= 0:
        return _run(cmd, timeout).returncode
    cmd = [cmd[0], "-progress", "pipe:1", "-nostats", *cmd[1:]]
    deadline = time.monotonic() + timeout
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            if time.monotonic() > deadline:
                proc.kill()
                raise BadMedia("That file took too long to process")
            key, _, value = line.strip().partition("=")
            if key == "out_time_us" and value.isdigit():
                progress(min(0.99, int(value) / 1000 / total_ms))
        return proc.wait(timeout=max(1.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired as e:
        raise BadMedia("That file took too long to process") from e
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def probe(path: str) -> dict:
    # Only local files: stops crafted playlists from making the server fetch URLs.
    res = _run(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-print_format", "json", "-show_format", "-show_streams", path]
    )
    if res.returncode != 0:
        raise BadMedia("We couldn't read that file")
    return json.loads(res.stdout or b"{}")


def _duration_ms(info: dict) -> int:
    try:
        return int(float(info.get("format", {}).get("duration", 0)) * 1000)
    except (TypeError, ValueError):
        return 0


def _fit(p: int) -> str:
    """A scale filter that brings the short side down to p (never up), keeping even sizes."""
    return f"scale='if(gt(iw,ih),-2,min({p},iw))':'if(gt(iw,ih),min({p},ih),-2)':flags=lanczos"


def _fitted(w: int, h: int, p: int) -> tuple[int, int]:
    """The size that _fit(p) makes of a picture."""
    k = min(1.0, p / min(w, h))
    return max(2, round(w * k / 2) * 2), max(2, round(h * k / 2) * 2)


def _save_overlay(data: bytes, path: str) -> None:
    """Checks the words that go over a video and writes them as a plain PNG."""
    try:
        img = Image.open(io.BytesIO(data), formats=["PNG"])
        if max(img.size) > MAX_OVERLAY_SIDE:
            raise BadMedia("We couldn't put the text on that video")
        img.convert("RGBA").save(path, "PNG")
    except (OSError, ValueError, SyntaxError) as e:
        raise BadMedia("We couldn't put the text on that video") from e


def _rotated(stream: dict) -> bool:
    """Whether a phone recorded this sideways (shown turned a quarter)."""
    angle = stream.get("tags", {}).get("rotate")
    for side in stream.get("side_data_list", []) or []:
        angle = side.get("rotation", angle)
    try:
        return abs(int(float(angle or 0))) % 180 == 90
    except (TypeError, ValueError):
        return False


def process_video(path: str, progress: Progress | None = None, edit: Edit | None = None) -> Output:
    if os.path.getsize(path) > MAX_VIDEO_BYTES:
        raise BadMedia("Videos can be at most 1 GB")
    info = probe(path)
    streams = info.get("streams", [])
    if not any(s.get("codec_type") == "video" for s in streams):
        raise BadMedia("That file has no video")
    duration = _duration_ms(info)
    seek: list[str] = []
    frame = ""
    if edit is not None:
        edit.check()
        start = min(edit.start_ms, max(0, duration - MIN_EDIT_MS))
        end = duration if edit.end_ms is None else min(edit.end_ms, duration)
        if end - start < MIN_EDIT_MS:
            raise BadMedia("Keep at least half a second of the video")
        if start > 0:
            seek = ["-ss", f"{start / 1000:.3f}"]
        duration = end - start
        frame = edit.frame_filter()
    if duration > MAX_VIDEO_SECONDS * 1000:
        raise BadMedia("Videos can be at most 1 hour long")
    has_audio = any(s.get("codec_type") == "audio" for s in streams) and not (edit and edit.mute)
    work = os.path.dirname(path)
    out_path = os.path.join(work, "out.mp4")
    thumb_path = os.path.join(work, "thumb.jpg")
    vs_in = next(s for s in streams if s.get("codec_type") == "video")
    shown_w, shown_h = int(vs_in.get("width") or 0), int(vs_in.get("height") or 0)
    if _rotated(vs_in):
        shown_w, shown_h = shown_h, shown_w
    if edit is not None and edit.turn % 180:
        shown_w, shown_h = shown_h, shown_w
    if edit is not None and edit.crop is not None:
        shown_w, shown_h = int(shown_w * edit.crop[2]), int(shown_h * edit.crop[3])
    short_side = min(shown_w, shown_h) or VIDEO_MAX_P
    main_p = min(VIDEO_MAX_P, short_side)
    sizes = [p for p in (VARIANT_PS if duration > VARIANTS_AFTER_MS else SHORT_VARIANT_PS) if p < main_p]
    # One decode feeds every size.
    graph = f"[0:v:0]{frame}{_fit(VIDEO_MAX_P)},format=yuv420p"
    words: list[str] = []
    if edit is not None and edit.overlay and shown_w and shown_h:
        words_path = os.path.join(work, "words.png")
        _save_overlay(edit.overlay, words_path)
        words = ["-i", words_path]
        w, h = _fitted(shown_w, shown_h, VIDEO_MAX_P)
        graph += f"[plain];[1:v]scale={w}:{h}:flags=lanczos[words];[plain][words]overlay=0:0,format=yuv420p"
    if sizes:
        graph += f",split={len(sizes) + 1}[main]" + "".join(f"[s{p}]" for p in sizes)
        graph += "".join(f";[s{p}]{_fit(p)}[v{p}]" for p in sizes)
    else:
        graph += "[main]"
    cmd = ["ffmpeg", "-y", "-v", "error", "-protocol_whitelist", "file", *seek, "-i", path, *words, "-filter_complex", graph]
    variant_paths = [(p, os.path.join(work, f"out_{p}.mp4")) for p in sizes]
    for label, target, crf in [("main", out_path, "23")] + [(f"v{p}", vp, "24") for p, vp in variant_paths]:
        cmd += ["-map", f"[{label}]", "-c:v", "libx264", "-preset", "veryfast", "-crf", crf, "-r", "30"]
        cmd += ["-map", "0:a:0", "-c:a", "aac", "-b:a", "128k", "-ac", "2"] if has_audio else ["-an"]
        cmd += [*NO_METADATA, "-movflags", "+faststart", "-t", f"{min(duration / 1000, MAX_VIDEO_SECONDS):.3f}", target]
    timeout = FFMPEG_TIMEOUT + FFMPEG_SECONDS_PER_SECOND * duration / 1000
    if _run_with_progress(cmd, min(duration, MAX_VIDEO_SECONDS * 1000), timeout, progress) != 0:
        raise BadMedia("We couldn't convert that video")
    _run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-ss",
            str(min(1.0, duration / 2000) if duration < 180_000 else min(30.0, duration / 10000)),
            "-i",
            out_path,
            "-frames:v",
            "1",
            "-vf",
            "scale='min(720,iw)':-2",
            "-q:v",
            "4",
            thumb_path,
        ]
    )
    out_info = probe(out_path)
    vs = next(s for s in out_info["streams"] if s.get("codec_type") == "video")
    base = uuid.uuid4().hex
    thumb = None
    if os.path.exists(thumb_path):
        with open(thumb_path, "rb") as f:
            thumb = f.read()
    return Output(
        "video",
        f"videos/{base}.mp4",
        None,
        "video/mp4",
        f"videos/{base}.jpg" if thumb else None,
        thumb,
        int(vs.get("width", 0)),
        int(vs.get("height", 0)),
        _duration_ms(out_info),
        path=out_path,
        variants=[(p, vp) for p, vp in variant_paths if os.path.exists(vp)],
    )


def process_audio(path: str) -> Output:
    if os.path.getsize(path) > MAX_AUDIO_BYTES:
        raise BadMedia("Audio can be at most 25 MB")
    info = probe(path)
    if not any(s.get("codec_type") == "audio" for s in info.get("streams", [])):
        raise BadMedia("That file has no audio")
    if _duration_ms(info) > MAX_AUDIO_SECONDS * 1000:
        raise BadMedia("Audio can be at most 5 minutes long")
    out_path = os.path.join(os.path.dirname(path), "out.m4a")
    res = _run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-i",
            path,
            "-vn",
            "-map",
            "0:a:0",
            "-c:a",
            "aac",
            "-b:a",
            "96k",
            "-ac",
            "1",
            *NO_METADATA,
            "-movflags",
            "+faststart",
            "-t",
            str(MAX_AUDIO_SECONDS),
            out_path,
        ]
    )
    if res.returncode != 0:
        raise BadMedia("We couldn't convert that audio")
    duration = _duration_ms(probe(out_path))
    with open(out_path, "rb") as f:
        data = f.read()
    return Output("audio", f"audio/{uuid.uuid4().hex}.m4a", data, "audio/mp4", duration_ms=duration)


@contextmanager
def converted(
    src_path: str, content_type: str, filename: str, progress: Progress | None = None, edit: Edit | None = None
) -> Iterator[Output]:
    """Converts the file at src_path in a private temp folder, removed when the block ends.

    A converted video stays on disk (Output.path) so an hour-long file never has to fit in memory.
    edit (videos only) trims and crops it on the way.
    """
    kind = kind_of(content_type, filename)
    work = tempfile.mkdtemp(prefix="media-")
    try:
        path = os.path.join(work, "input")
        shutil.copyfile(src_path, path)
        label = ai_label.read(path)
        if edit is not None:
            if kind != "video":
                raise BadMedia("Only videos can be trimmed")
            out = process_video(path, progress, edit)
        elif kind == "image":
            with open(path, "rb") as f:
                out = process_image(f.read())
        elif kind == "video":
            # A "video" with only sound (some recorders label voice notes that way) is audio.
            streams = probe(path).get("streams", [])
            kinds = {st.get("codec_type") for st in streams}
            only_sound = "video" not in kinds and "audio" in kinds
            out = process_audio(path) if only_sound else process_video(path, progress)
        else:
            out = process_audio(path)
        out.ai_label = label
        yield out
    finally:
        shutil.rmtree(work, ignore_errors=True)


def process_file(src_path: str, content_type: str, filename: str) -> Output:
    """Converts the file at src_path and returns it in memory (used for small files and tests)."""
    with converted(src_path, content_type, filename) as out:
        if out.path:
            with open(out.path, "rb") as f:
                out.data = f.read()
            out.path = None
        return out

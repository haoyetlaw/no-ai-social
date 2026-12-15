import io
import os
import subprocess

import pytest
from PIL import Image

from app import images, media, samples


def _img_bytes(fmt="PNG", size=(3000, 2000), mode="RGB"):
    out = io.BytesIO()
    Image.new(mode, size, (10, 120, 200) if mode == "RGB" else (10, 120, 200, 128)).save(out, fmt)
    return out.getvalue()


def _ffmpeg(tmp_path, args, name):
    path = str(tmp_path / name)
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args, path], check=True)
    return path


def test_image_is_resized_and_thumbnailed(tmp_path):
    src = tmp_path / "big.png"
    src.write_bytes(_img_bytes())
    out = media.process_file(str(src), "image/png", "big.png")
    assert out.media_type == "image" and out.content_type == "image/jpeg"
    assert max(out.width, out.height) == media.IMAGE_MAX_SIDE
    assert out.data[:3] == b"\xff\xd8\xff" and out.thumb[:3] == b"\xff\xd8\xff"
    thumb = Image.open(io.BytesIO(out.thumb))
    assert max(thumb.size) == media.THUMB_MAX_SIDE


def test_transparent_png_gets_white_background():
    img = images.open_image(_img_bytes(size=(10, 10), mode="RGBA"))
    assert img.mode == "RGB"


def test_garbage_image_is_refused(tmp_path):
    src = tmp_path / "x.png"
    src.write_bytes(b"definitely not a png")
    with pytest.raises(media.BadMedia):
        media.process_file(str(src), "image/png", "x.png")


def test_video_is_converted_to_mp4_with_cover(tmp_path):
    src = _ffmpeg(
        tmp_path,
        [
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=2:size=1920x1080:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-shortest",
            "-c:v",
            "libx264",
        ],
        "in.mov",
    )
    out = media.process_file(src, "video/quicktime", "in.mov")
    assert out.media_type == "video" and out.content_type == "video/mp4"
    assert out.width == 1920 and out.height == 1080  # 1080p on the short side
    assert out.variants == []  # short clips get no smaller versions
    assert 1500 <= out.duration_ms <= 2500
    assert out.thumb and out.thumb[:3] == b"\xff\xd8\xff"


def test_long_video_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "MAX_VIDEO_SECONDS", 1)
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10"], "long.mp4")
    with pytest.raises(media.BadMedia, match="1 hour"):
        media.process_file(src, "video/mp4", "long.mp4")


def test_voice_note_is_converted_to_m4a(tmp_path):
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "sine=frequency=300:duration=3", "-c:a", "libopus"], "voice.webm")
    out = media.process_file(src, "audio/webm", "voice.webm")
    assert out.media_type == "audio" and out.content_type == "audio/mp4"
    assert 2500 <= out.duration_ms <= 3500
    assert out.key.endswith(".m4a")


def test_unknown_type_is_refused(tmp_path):
    src = tmp_path / "doc.pdf"
    src.write_bytes(b"%PDF-1.4")
    with pytest.raises(media.BadMedia):
        media.process_file(str(src), "application/pdf", "doc.pdf")


def test_temp_files_are_cleaned_up(tmp_path, monkeypatch):
    made = []
    real = media.tempfile.mkdtemp
    monkeypatch.setattr(media.tempfile, "mkdtemp", lambda **kw: made.append(real(**kw)) or made[-1])
    src = tmp_path / "a.png"
    src.write_bytes(_img_bytes(size=(50, 50)))
    media.process_file(str(src), "image/png", "a.png")
    assert made and not os.path.exists(made[0])


def test_sample_gif_is_animated():
    data = samples.make_gif("lol", (200, 100, 0), frames=4, size=80)
    img = Image.open(io.BytesIO(data))
    assert img.format == "GIF" and img.n_frames == 4


def test_avatar_is_square():
    key, data = images.make_avatar(_img_bytes(size=(800, 400)))
    assert key.startswith("avatars/") and Image.open(io.BytesIO(data)).size == (320, 320)


def test_sticker_keeps_transparency():
    import io as _io

    from PIL import Image as _Image

    from app import images

    src = _Image.new("RGBA", (800, 400), (0, 0, 0, 0))
    src.paste((255, 0, 0, 255), (100, 100, 300, 300))
    buf = _io.BytesIO()
    src.save(buf, "PNG")
    key, png = images.make_sticker(buf.getvalue())
    out = _Image.open(_io.BytesIO(png))
    assert key.startswith("stickers/") and key.endswith(".png")
    assert out.mode == "RGBA" and max(out.size) <= images.STICKER_SIZE
    assert out.getpixel((0, 0))[3] == 0


def test_video_reports_progress_and_stays_on_disk(tmp_path):
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=30", "-c:v", "libx264"], "p.mp4")
    seen = []
    with media.converted(src, "video/mp4", "p.mp4", seen.append) as out:
        assert out.data is None and os.path.getsize(out.path) > 0
        work = os.path.dirname(out.path)
    assert not os.path.exists(work)
    assert seen and all(0 <= p < 1 for p in seen) and seen == sorted(seen)


def test_jobs_run_in_background_and_report(tmp_path, monkeypatch):
    import time

    from app import jobs

    monkeypatch.setattr(jobs, "JOBS_DIR", str(tmp_path / "jobs"))
    cleaned = []
    ok = jobs.start(lambda progress: progress(0.5) or {"url": "/media/x.mp4"}, lambda: cleaned.append(1))

    def refuse(progress):
        raise media.BadMedia("Videos can be at most 1 hour long")

    bad = jobs.start(refuse, lambda: cleaned.append(2))
    for _ in range(50):
        if jobs.get(ok)["state"] == "done" and jobs.get(bad)["state"] == "failed":
            break
        time.sleep(0.05)
    assert jobs.get(ok) | {"updated": 0} == {"state": "done", "progress": 1, "result": {"url": "/media/x.mp4"}, "updated": 0}
    assert jobs.get(bad)["error"] == "Videos can be at most 1 hour long"
    assert sorted(cleaned) == [1, 2]
    assert jobs.get("../../etc/passwd") is None


def test_stalled_job_reads_as_failed(tmp_path, monkeypatch):
    from app import jobs

    monkeypatch.setattr(jobs, "JOBS_DIR", str(tmp_path))
    jobs._write("a" * 32, state="running", progress=0.2)
    monkeypatch.setattr(jobs.time, "time", lambda: 10**12)
    assert jobs.get("a" * 32)["state"] == "failed"


def test_long_video_gets_smaller_versions(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "VARIANTS_AFTER_MS", 1000)
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "testsrc=duration=2:size=1280x720:rate=10", "-c:v", "libx264"], "wide.mp4")
    with media.converted(src, "video/mp4", "wide.mp4") as out:
        assert (out.width, out.height) == (1280, 720)
        assert [p for p, _ in out.variants] == [480]  # nothing at or above the source's own size
        info = media.probe(out.variants[0][1])
        v = next(s for s in info["streams"] if s["codec_type"] == "video")
        assert (v["width"], v["height"]) == (854, 480)


def test_vertical_video_keeps_its_short_side(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "VARIANTS_AFTER_MS", 1000)
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "testsrc=duration=2:size=1080x1920:rate=10", "-c:v", "libx264"], "tall.mp4")
    with media.converted(src, "video/mp4", "tall.mp4") as out:
        assert (out.width, out.height) == (1080, 1920)
        assert [p for p, _ in out.variants] == [720, 480]
        v = next(s for s in media.probe(out.variants[0][1])["streams"] if s["codec_type"] == "video")
        assert (v["width"], v["height"]) == (720, 1280)


def test_sample_photos_and_avatar_are_real_images():
    from app import sample_content

    for seed in range(len(sample_content.SCENES)):
        img = Image.open(io.BytesIO(sample_content.photo(seed)))
        assert img.format == "JPEG" and min(img.size) >= 1080
    assert Image.open(io.BytesIO(sample_content.avatar(1, "MO"))).size == (400, 400)


@pytest.mark.parametrize("kind,size", [("short", (720, 1280)), ("video", (1280, 720))])
def test_sample_videos_convert_like_uploads(kind, size):
    from app import sample_content

    path = sample_content.video(7, kind, "A sample title that is long enough to wrap", "@someone", 4)
    try:
        out = media.process_file(path, "video/mp4", "sample.mp4")
    finally:
        import shutil

        shutil.rmtree(os.path.dirname(path), ignore_errors=True)
    assert out.media_type == "video" and (out.width, out.height) == size
    assert 3500 <= out.duration_ms <= 4500 and out.thumb

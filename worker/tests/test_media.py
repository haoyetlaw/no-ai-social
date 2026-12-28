import io
import json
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


def test_photo_gets_a_smaller_version_when_that_saves_data():
    noise = Image.effect_noise((3000, 2000), 80).convert("RGB")
    raw = io.BytesIO()
    noise.save(raw, "JPEG", quality=92)
    out = media.process_image(raw.getvalue())
    p, jpeg = out.small
    small = Image.open(io.BytesIO(jpeg))
    assert max(small.size) == media.IMAGE_SMALL_SIDE and min(small.size) == p
    assert len(jpeg) < len(out.data) * 0.7
    assert "small" not in out.meta()


def test_photo_forgets_what_was_written_into_it():
    exif = Image.Exif()
    exif[0x010E] = "SECRET exif"
    raw = io.BytesIO()
    Image.effect_noise((1600, 1200), 60).convert("RGB").save(raw, "JPEG", exif=exif, xmp=b"SECRET xmp", comment=b"SECRET comment")
    assert raw.getvalue().count(b"SECRET") == 3
    out = media.process_image(raw.getvalue())
    pictures = [out.data, out.thumb, out.small[1], images.make_avatar(raw.getvalue())[1], images.make_cover(raw.getvalue())[1]]
    assert not [p for p in pictures if b"SECRET" in p]


def test_small_photo_stays_as_it_is():
    assert media.process_image(_img_bytes(size=(800, 600))).small is None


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
    assert [p for p, _ in out.variants] == [480]  # a short one gets the smallest version only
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


def test_location_and_device_are_removed(tmp_path):
    where = ["-metadata", "location=+03.1390+101.6869/", "-metadata", "title=Home", "-metadata:s", "handler_name=My phone"]
    video = ["-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=10"]
    sound = ["-f", "lavfi", "-i", "sine=duration=1"]
    clip = _ffmpeg(tmp_path, [*video, *sound, *where], "gps.mp4")
    assert "+03.1390" in json.dumps(media.probe(clip))  # the test file really has a place in it
    filmed = media.process_file(clip, "video/mp4", "gps.mp4")
    voice = media.process_file(_ffmpeg(tmp_path, [*sound, *where], "gps.m4a"), "audio/mp4", "gps.m4a")
    for out in (filmed, voice):
        saved = tmp_path / "public"
        saved.write_bytes(out.data)
        found = json.dumps(media.probe(str(saved)))
        assert not any(secret in found for secret in ("+03.1390", "Home", "My phone")), found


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
        # The clean-up runs just after the final state is written, so wait for it too.
        if jobs.get(ok)["state"] == "done" and jobs.get(bad)["state"] == "failed" and len(cleaned) == 2:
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


def test_edit_trims_and_crops(tmp_path):
    src = _ffmpeg(
        tmp_path,
        [
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=4:size=1280x720:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=4",
            "-shortest",
            "-c:v",
            "libx264",
        ],
        "wide.mp4",
    )
    # The middle two seconds, cut to a vertical 9:16 slice from the right half.
    edit = media.Edit(1000, 3000, (0.5, 0.0, 0.28125, 1.0))
    with media.converted(src, "video/mp4", "wide.mp4", edit=edit) as out:
        assert 1800 <= out.duration_ms <= 2200
        assert (out.width, out.height) == (360, 720)
        assert out.thumb and out.thumb[:3] == b"\xff\xd8\xff"
        streams = media.probe(out.path)["streams"]
        assert any(s["codec_type"] == "audio" for s in streams)


def test_edit_only_trims(tmp_path):
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10", "-c:v", "libx264"], "a.mp4")
    with media.converted(src, "video/mp4", "a.mp4", edit=media.Edit(0, 1000)) as out:
        assert (out.width, out.height) == (320, 240)
        assert 800 <= out.duration_ms <= 1200


def test_edit_turns_mutes_and_writes(tmp_path):
    # Red on the left, blue on the right, with sound.
    src = _ffmpeg(
        tmp_path,
        ["-f", "lavfi", "-i", "color=red:size=320x360:duration=2,pad=640:360:0:0:blue"]
        + ["-f", "lavfi", "-i", "sine=duration=2", "-shortest", "-c:v", "libx264"],
        "wide.mp4",
    )
    words = Image.new("RGBA", (180, 320), (0, 0, 0, 0))
    words.paste((255, 255, 255, 255), (0, 0, 180, 80))
    png = io.BytesIO()
    words.save(png, "PNG")
    edit = media.Edit(turn=90, mute=True, overlay=png.getvalue())
    with media.converted(src, "video/mp4", "wide.mp4", edit=edit) as out:
        assert (out.width, out.height) == (360, 640)
        assert all(s["codec_type"] != "audio" for s in media.probe(out.path)["streams"])
        frame = Image.open(io.BytesIO(out.thumb)).convert("RGB")
        assert min(frame.getpixel((180, 80))) > 200  # the words, at the top
        assert frame.getpixel((180, 250))[0] > 180  # what was left is up after a clockwise turn
        assert frame.getpixel((180, 560))[2] > 180
    with media.converted(src, "video/mp4", "wide.mp4", edit=media.Edit(flip=True)) as out:
        frame = Image.open(io.BytesIO(out.thumb)).convert("RGB")
        assert frame.getpixel((100, 180))[2] > 180 and frame.getpixel((540, 180))[0] > 180


def test_an_overlay_must_be_a_png(tmp_path):
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=10", "-c:v", "libx264"], "a.mp4")
    for bad in (b"not a picture", _img_bytes("JPEG")):
        with pytest.raises(media.BadMedia), media.converted(src, "video/mp4", "a.mp4", edit=media.Edit(overlay=bad)):
            pass


def test_photos_keep_their_colours():
    """A photo saved in another colour space looks the same once its profile is gone."""
    from PIL import ImageCms

    # sRGB with red and green swapped, so what the file calls red is green on a screen.
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    swapped = profile.replace(b"rXYZ", b"?XYZ").replace(b"gXYZ", b"rXYZ").replace(b"?XYZ", b"gXYZ")

    def opened(icc):
        out = io.BytesIO()
        Image.new("RGB", (50, 50), (220, 30, 30)).save(out, "PNG", icc_profile=icc)
        return images.open_image(out.getvalue()).getpixel((5, 5))

    r, g, _ = opened(swapped)
    assert g > 180 and r < 80
    assert opened(b"nonsense") == (220, 30, 30)


@pytest.mark.parametrize(
    "edit",
    [
        media.Edit(turn=45),
        media.Edit(1000, 1200),  # too short
        media.Edit(0, None, (0.5, 0, 0.8, 1)),  # past the right edge
        media.Edit(0, None, (0, 0, 0.01, 1)),  # too thin
    ],
)
def test_bad_edits_are_refused(edit):
    with pytest.raises(media.BadMedia):
        edit.check()


def test_cover_is_a_jpeg_no_bigger_than_1280():
    key, data = images.make_cover(_img_bytes(size=(3000, 2000)))
    img = Image.open(io.BytesIO(data))
    assert key.startswith("videos/covers/") and img.format == "JPEG" and max(img.size) == images.COVER_MAX_SIDE


def test_edit_endpoint_checks_the_video(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from app import main

    started = []
    monkeypatch.setattr(main.jobs, "start", lambda work, on_exit: started.append(work) or "j" * 32)
    client = TestClient(main.app)  # no lifespan: storage isn't touched
    ok = client.post("/media/edit", json={"url": f"/media/videos/{'a' * 32}.mp4", "start_ms": 0, "end_ms": 2000})
    assert ok.status_code == 200 and ok.json() == {"job": "j" * 32}
    assert client.post("/media/edit", json={"url": "/media/images/x.jpg"}).status_code == 400
    assert client.post("/media/edit", json={"url": "http://evil/videos/x.mp4"}).status_code == 400
    bad = client.post("/media/edit", json={"url": f"/media/videos/{'a' * 32}.mp4", "start_ms": 1000, "end_ms": 1100})
    assert bad.status_code == 400 and "half a second" in bad.json()["detail"]
    words = client.post("/media/edit", json={"url": f"/media/videos/{'a' * 32}.mp4", "overlay": "%%%"})
    assert words.status_code == 400
    assert len(started) == 1


def test_edit_starts_from_the_kept_original(monkeypatch, tmp_path):
    from app import main

    monkeypatch.setattr(main, "ORIGINALS_DIR", str(tmp_path / "orig"))
    src = _ffmpeg(tmp_path, ["-f", "lavfi", "-i", "testsrc=duration=2:size=640x480:rate=10", "-c:v", "libx264"], "o.mp4")
    base = "b" * 32
    main._keep_original(src, {"url": f"/media/videos/{base}.mp4"})
    assert os.path.exists(tmp_path / "orig" / base) and not os.path.exists(src)
    assert main._original_path("videos/../../etc.mp4") is None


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


def test_only_uploads_can_be_deleted(monkeypatch):
    from fastapi.testclient import TestClient

    from app import main, storage

    deleted = []

    class Store:
        def delete_object(self, Bucket, Key):
            deleted.append(Key)

    monkeypatch.setattr(storage, "_client", Store())
    name = "0123456789abcdef0123456789abcdef"
    uploads = [
        f"images/{name}.jpg",
        f"images/{name}_t.jpg",
        f"videos/{name}_720.mp4",
        f"videos/covers/{name}.jpg",
        f"avatars/{name}.jpg",
    ]
    others = [
        "/media/gifs/lol.gif",
        f"/media/sealed/{name}.bin",
        f"/media/images/../gifs/{name}.gif",
        f"https://lh3.googleusercontent.com/images/{name}.jpg",
        "",
    ]
    client = TestClient(main.app)  # no lifespan: storage isn't touched
    r = client.post("/files/delete", json={"urls": [f"/media/{k}" for k in uploads] + others})
    assert r.status_code == 200 and r.json() == {"deleted": len(uploads)}
    assert sorted(deleted) == sorted([*uploads, f"images/{name}_s.jpg"])

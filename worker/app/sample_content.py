"""Sample photos, long videos and shorts for trying the app, drawn from code.

The admin dashboard's "Add sample content" asks for these one at a time. Every file is
made here (no downloads), then goes through the same conversion as a real upload, so the
results look and play exactly like what people post.
"""

import io
import math
import os
import random
import shutil
import subprocess
import tempfile

from PIL import Image, ImageDraw, ImageFilter, ImageFont

from . import media

PHOTO_SIZES = [(1080, 1350), (1080, 1080), (1350, 1080), (1080, 1350)]

PALETTES = [
    # sky top, sky bottom, sun, land (far to near)
    ((22, 32, 74), (250, 140, 92), (255, 214, 140), [(120, 70, 110), (78, 46, 86), (40, 24, 52)]),
    ((96, 165, 226), (236, 244, 250), (255, 250, 220), [(124, 158, 176), (76, 112, 120), (38, 70, 66)]),
    ((54, 20, 70), (255, 94, 98), (255, 196, 108), [(150, 54, 92), (98, 30, 70), (46, 14, 40)]),
    ((14, 40, 64), (108, 186, 196), (244, 252, 236), [(58, 116, 126), (32, 78, 88), (14, 44, 52)]),
    ((250, 196, 120), (255, 238, 200), (255, 120, 60), [(196, 128, 86), (150, 86, 60), (96, 52, 40)]),
    ((8, 10, 28), (40, 44, 92), (236, 236, 255), [(32, 36, 70), (20, 22, 48), (8, 10, 24)]),
]


def _font(size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.load_default(size=size)


def _gradient(size: tuple[int, int], top: tuple, bottom: tuple) -> Image.Image:
    w, h = size
    mask = Image.linear_gradient("L").resize((w, h))
    return Image.composite(Image.new("RGB", size, bottom), Image.new("RGB", size, top), mask)


def _ridge(rng: random.Random, w: int, base: float, rough: float) -> list[tuple[float, float]]:
    pts, y = [], base
    for x in range(0, w + 40, 40):
        y += rng.uniform(-rough, rough)
        y = min(max(y, base - rough * 3), base + rough * 3)
        pts.append((x, y))
    return pts


def _glow(img: Image.Image, xy: tuple[float, float], r: float, color: tuple) -> None:
    """A soft sun: a blurred disc (blurred small, then scaled up) under a sharp one."""
    w, h = img.size
    small = Image.new("L", (w // 4, h // 4), 0)
    x, y, R = xy[0] / 4, xy[1] / 4, r * 2.2 / 4
    ImageDraw.Draw(small).ellipse((x - R, y - R, x + R, y + R), fill=150)
    halo = small.filter(ImageFilter.GaussianBlur(r / 5)).resize((w, h))
    img.paste(Image.new("RGB", (w, h), color), (0, 0), halo)
    ImageDraw.Draw(img).ellipse((xy[0] - r, xy[1] - r, xy[0] + r, xy[1] + r), fill=color)


def _mountains(rng: random.Random, size: tuple[int, int], pal) -> Image.Image:
    w, h = size
    top, bottom, sun, lands = pal
    img = _gradient(size, top, bottom)
    _glow(img, (rng.uniform(0.2, 0.8) * w, rng.uniform(0.35, 0.55) * h), rng.uniform(0.06, 0.1) * w, sun)
    d = ImageDraw.Draw(img)
    for i, color in enumerate(lands):
        pts = _ridge(rng, w, h * (0.55 + 0.13 * i), h * (0.03 - 0.006 * i))
        d.polygon(pts + [(w, h), (0, h)], fill=color)
    return img


def _sea(rng: random.Random, size: tuple[int, int], pal) -> Image.Image:
    w, h = size
    top, bottom, sun, lands = pal
    horizon = int(h * rng.uniform(0.5, 0.62))
    img = _gradient(size, top, bottom)
    sx = rng.uniform(0.3, 0.7) * w
    _glow(img, (sx, horizon - 0.05 * h), 0.07 * w, sun)
    d = ImageDraw.Draw(img)
    d.rectangle((0, horizon, w, h), fill=lands[1])
    for i in range(48):
        y = horizon + (i / 48) ** 1.6 * (h - horizon)
        amp = 2 + i * 0.25
        pts = [(x, y + amp * math.sin(x / (30 + i) + i)) for x in range(0, w + 20, 20)]
        d.line(pts, fill=lands[0] if i % 2 else lands[2], width=max(1, int(1 + i / 10)))
    for i in range(14):
        y = horizon + 6 + i * (h - horizon) / 16
        half = (0.08 - i * 0.004) * w
        d.line((sx - half + rng.uniform(-20, 20), y, sx + half, y), fill=sun, width=3)
    return img


def _city(rng: random.Random, size: tuple[int, int], pal) -> Image.Image:
    w, h = size
    img = _gradient(size, PALETTES[5][0], PALETTES[5][1] if rng.random() < 0.5 else pal[0])
    d = ImageDraw.Draw(img)
    for _ in range(140):
        x, y = rng.uniform(0, w), rng.uniform(0, h * 0.5)
        d.point((x, y), fill=(255, 255, 255))
    _glow(img, (rng.uniform(0.15, 0.85) * w, 0.18 * h), 0.04 * w, (240, 240, 220))
    d = ImageDraw.Draw(img)
    x = -20
    while x < w:
        bw = rng.uniform(0.07, 0.16) * w
        bh = rng.uniform(0.25, 0.7) * h
        shade = rng.randint(10, 34)
        d.rectangle((x, h - bh, x + bw, h), fill=(shade, shade, shade + 14))
        for wy in range(int(h - bh + 16), h - 10, 26):
            for wx in range(int(x + 10), int(x + bw - 12), 22):
                if rng.random() < 0.45:
                    d.rectangle((wx, wy, wx + 10, wy + 14), fill=rng.choice([(255, 214, 120), (255, 236, 180), (180, 220, 255)]))
        x += bw + rng.uniform(2, 14)
    return img


def _shapes(rng: random.Random, size: tuple[int, int], pal) -> Image.Image:
    w, h = size
    bg = rng.choice([(243, 237, 225), (30, 26, 21), (232, 222, 206), (18, 30, 44)])
    img = Image.new("RGB", size, bg)
    colors = [pal[0], pal[1], pal[2], *pal[3], (217, 69, 43), (46, 107, 79)]
    for _ in range(rng.randint(5, 9)):
        layer = Image.new("RGBA", size, (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        c = rng.choice(colors) + (rng.randint(150, 235),)
        cx, cy, r = rng.uniform(0, w), rng.uniform(0, h), rng.uniform(0.1, 0.35) * min(w, h)
        shape = rng.choice(["circle", "rect", "tri", "arc"])
        if shape == "circle":
            d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=c)
        elif shape == "rect":
            d.rectangle((cx - r, cy - r * 0.6, cx + r, cy + r * 0.6), fill=c)
        elif shape == "tri":
            d.polygon([(cx, cy - r), (cx + r, cy + r), (cx - r, cy + r)], fill=c)
        else:
            d.arc((cx - r, cy - r, cx + r, cy + r), rng.randint(0, 180), rng.randint(200, 360), fill=c, width=int(r / 4))
        img.paste(layer, (0, 0), layer)
    return img


def _forest(rng: random.Random, size: tuple[int, int], pal) -> Image.Image:
    w, h = size
    img = _gradient(size, (196, 222, 214), (238, 232, 206)) if rng.random() < 0.5 else _gradient(size, pal[0], pal[1])
    d = ImageDraw.Draw(img)
    greens = [(120, 160, 130), (74, 120, 92), (40, 84, 62), (20, 52, 40)]
    for row, color in enumerate(greens):
        base = h * (0.5 + 0.15 * row)
        x = rng.uniform(-60, 0)
        while x < w + 60:
            th = rng.uniform(0.18, 0.32) * h * (1 + row * 0.15)
            tw = th * rng.uniform(0.32, 0.45)
            d.polygon([(x, base - th), (x + tw / 2, base), (x - tw / 2, base)], fill=color)
            x += tw * rng.uniform(0.45, 0.8)
        d.rectangle((0, base - 2, w, h), fill=color)
    return img


SCENES = [_mountains, _sea, _city, _shapes, _forest]


def photo(seed: int) -> bytes:
    rng = random.Random(seed)
    size = PHOTO_SIZES[seed % len(PHOTO_SIZES)]
    pal = PALETTES[rng.randrange(len(PALETTES))]
    img = SCENES[seed % len(SCENES)](rng, size, pal)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=90)
    return out.getvalue()


def avatar(seed: int, initials: str) -> bytes:
    pal = PALETTES[seed % len(PALETTES)]
    img = _gradient((400, 400), pal[0], pal[1])
    d = ImageDraw.Draw(img)
    d.text(
        (200, 205),
        initials.upper()[:2],
        fill=(255, 255, 255),
        font=_font(170),
        anchor="mm",
        stroke_width=4,
        stroke_fill=pal[3][2],
    )
    out = io.BytesIO()
    img.save(out, "PNG")
    return out.getvalue()


def _card(size: tuple[int, int], title: str, sub: str, short: bool) -> Image.Image:
    """The title drawn over a video: big words on a dark band (higher up on shorts, clear of the caption)."""
    w, h = size
    img = Image.new("RGBA", size, (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    big = _font(int(min(w, h) * (0.075 if not short else 0.09)))
    small = _font(int(min(w, h) * (0.038 if not short else 0.05)))
    lines, line = [], ""
    for word in title.split():
        test = f"{line} {word}".strip()
        if d.textlength(test, font=big) > w * 0.84 and line:
            lines.append(line)
            line = word
        else:
            line = test
    lines.append(line)
    lh = big.size * 1.2
    block = lh * len(lines) + (small.size * 1.8 if sub else 0)
    top = h * 0.36 - block / 2 if short else (h - block) / 2
    d.rectangle((0, top - lh * 0.6, w, top + block + lh * 0.4), fill=(0, 0, 0, 120))
    for i, text in enumerate(lines):
        d.text((w / 2, top + i * lh + lh / 2), text, font=big, fill=(255, 255, 255, 255), anchor="mm")
    if sub:
        d.text((w / 2, top + len(lines) * lh + small.size), sub, font=small, fill=(255, 255, 255, 210), anchor="mm")
    return img


def _source(kind: str, rng: random.Random, w: int, h: int, seconds: int) -> str:
    """An ffmpeg moving-picture source that looks different for each sample."""
    pal = PALETTES[rng.randrange(len(PALETTES))]

    def hexc(c):
        return "0x{:02x}{:02x}{:02x}".format(*c)

    options = ["gradients", "life", "cells", "test"] if kind == "video" else ["gradients", "gradients", "life", "cells"]
    choice = rng.choice(options)
    if choice == "gradients":
        cols = [pal[0], pal[1], pal[2], pal[3][0]]
        return f"gradients=s={w}x{h}:r=30:d={seconds}:speed={rng.uniform(0.01, 0.03):.3f}:n=4:" + ":".join(
            f"c{i}={hexc(c)}" for i, c in enumerate(cols)
        )
    if choice == "life":
        sw, sh = w // 8, h // 8
        return (
            f"life=s={sw}x{sh}:r=15:ratio={rng.uniform(0.08, 0.2):.2f}:mold=12:seed={rng.randint(1, 99999)}:"
            f"life_color={hexc(pal[2])}:death_color={hexc(pal[3][2])}:mold_color={hexc(pal[3][0])},"
            f"scale={w}:{h}:flags=neighbor,fps=30,trim=duration={seconds}"
        )
    if choice == "cells":
        sw, sh = w // 6, h // 6
        rule = rng.choice([30, 90, 110, 150, 18, 126])
        return (
            f"cellauto=s={sw}x{sh}:r=20:rule={rule}:random_fill_ratio=.5:seed={rng.randint(1, 99999)}:scroll=1,"
            f"scale={w}:{h}:flags=neighbor,negate=1,"
            f"colorchannelmixer=rr={pal[0][0] / 255:.2f}:gg={pal[1][1] / 255:.2f}:bb={pal[2][2] / 255:.2f},"
            f"fps=30,trim=duration={seconds}"
        )
    return f"testsrc2=s={w}x{h}:r=30:d={seconds}"


def _music(rng: random.Random, seconds: int) -> str:
    """A soft, slowly changing chord, so the volume and mute buttons have something to do."""
    root = rng.choice([110, 130.8, 146.8, 164.8, 196])
    ratios = rng.choice([(1, 1.25, 1.5), (1, 1.2, 1.5), (1, 1.333, 1.682), (1, 1.5, 2)])
    voices = "+".join(f"0.07*sin(2*PI*{root * r:.2f}*t)" for r in ratios)
    swell = f"(0.65+0.35*sin(2*PI*t/{rng.uniform(5, 9):.1f}))"
    return f"aevalsrc='({voices})*{swell}':s=44100:d={seconds}"


def video(seed: int, kind: str, title: str, sub: str, seconds: int) -> str:
    """Makes a source video and returns its path (inside a temp folder the caller removes)."""
    rng = random.Random(seed)
    w, h = (1280, 720) if kind == "video" else (720, 1280)
    work = tempfile.mkdtemp(prefix="sample-")
    card = os.path.join(work, "card.png")
    _card((w, h), title, sub, short=kind != "video").save(card)
    out = os.path.join(work, "sample.mp4")
    # Long videos show the title for the first seconds; shorts keep it on screen.
    show = "between(t,0,6)" if kind == "video" else "1"
    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        _source(kind, rng, w, h, seconds),
        "-loop",
        "1",
        "-i",
        card,
        "-f",
        "lavfi",
        "-i",
        _music(rng, seconds),
        "-filter_complex",
        f"[0:v][1:v]overlay=0:0:enable='{show}':shortest=1,format=yuv420p[v]",
        "-map",
        "[v]",
        "-map",
        "2:a",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "20",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-t",
        str(seconds),
        out,
    ]
    try:
        subprocess.run(cmd, check=True, timeout=600 + seconds * 4, capture_output=True)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as e:
        shutil.rmtree(work, ignore_errors=True)
        err = getattr(e, "stderr", b"") or b""
        raise media.BadMedia(f"Couldn't make the sample video: {err.decode(errors='replace')[-300:]}") from e
    return out

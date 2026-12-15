"""Makes the sample GIFs used when no GIPHY key is set (names match the API's list)."""

import io
import logging
import math

from PIL import Image, ImageDraw, ImageFont

from . import storage

log = logging.getLogger("worker.samples")

SAMPLES = {
    "hello": (66, 133, 244),
    "lol": (251, 188, 5),
    "wow": (234, 67, 53),
    "yes": (52, 168, 83),
    "no": (120, 120, 120),
    "love": (233, 30, 99),
    "party": (156, 39, 176),
    "thanks": (0, 150, 136),
    "sad": (63, 81, 181),
    "cool": (0, 188, 212),
    "omg": (255, 87, 34),
    "bye": (121, 85, 72),
}


def make_gif(word: str, color: tuple[int, int, int], frames: int = 12, size: int = 200) -> bytes:
    font = ImageFont.load_default(size=44)
    images = []
    for i in range(frames):
        t = i / frames
        img = Image.new("RGB", (size, size), color)
        d = ImageDraw.Draw(img)
        r = 70 + 12 * math.sin(2 * math.pi * t)
        c = size / 2
        d.ellipse((c - r, c - r, c + r, c + r), fill=tuple(min(255, v + 60) for v in color))
        dy = 8 * math.sin(2 * math.pi * t)
        d.text((c, c + dy), word.upper(), fill=(255, 255, 255), font=font, anchor="mm", stroke_width=2, stroke_fill=(0, 0, 0))
        images.append(img.convert("P", palette=Image.Palette.ADAPTIVE))
    out = io.BytesIO()
    images[0].save(out, "GIF", save_all=True, append_images=images[1:], duration=80, loop=0, optimize=True)
    return out.getvalue()


def ensure_samples() -> None:
    for word, color in SAMPLES.items():
        key = f"gifs/{word}.gif"
        if storage.exists(key):
            continue
        storage.put(key, make_gif(word, color), "image/gif")
    log.info("sample GIFs ready")

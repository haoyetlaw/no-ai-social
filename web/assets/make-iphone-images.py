"""Makes the Home Screen icons and the iPhone and iPad launch screens in web/public.

    pip install pillow && python web/assets/make-iphone-images.py

Run it again after changing the art in this folder, or after adding a new screen size to
web/src/lib/launch-screens.json (width, height and pixels per point, held upright).
"""

import json
from pathlib import Path

from PIL import Image

HERE = Path(__file__).parent
PUBLIC = HERE.parent / "public"
SCREENS = json.loads((HERE.parent / "src/lib/launch-screens.json").read_text())


def save(img, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    img.convert("RGB").quantize(64, dither=Image.Dither.NONE).save(path)


icon = Image.open(HERE / "icon-only.png").convert("RGB")
for size in (180, 192, 512):
    save(icon.resize((size, size), Image.Resampling.LANCZOS), PUBLIC / f"icons/icon-{size}.png")

# The square art has plenty of room around the mark: scale it to the mark, then crop or fill.
for look in ("light", "dark"):
    art = Image.open(HERE / ("splash.png" if look == "light" else "splash-dark.png")).convert("RGB")
    paper = art.getpixel((2, 2))
    for w, h, scale, *ipad in SCREENS:
        side = round((680 if ipad else 560) * scale * 2)
        mark = art.resize((side, side), Image.Resampling.LANCZOS)
        for width, height in [(w, h), (h, w)] if ipad else [(w, h)]:
            page = Image.new("RGB", (width * scale, height * scale), paper)
            page.paste(mark, ((page.width - side) // 2, (page.height - side) // 2))
            save(page, PUBLIC / f"launch/{look}-{width}x{height}@{scale}.png")
